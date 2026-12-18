import type { Env } from '../types';
import { supabaseSelect, supabaseDelete, supabaseUpdate } from './supabase';
import { deleteAccount, listAccounts } from './unipile';
import {
  cancelCardCheckout,
  cancelPixAutomaticAuthorization,
  listPayments,
  pixAutomaticAuthorizationStatus,
} from './asaas';

// Faxina de checkouts abandonados (review F2.25, I1; refeita na 2a rodada do
// review). Roda de hora em hora pelo cron do Worker (wrangler.jsonc).
//
// Alvo: tenant que nasceu no checkout (cartao ou Pix Automatico) e NUNCA pagou:
// vinculo `pending`, `canceled` (o proprio cliente recomecou o checkout ou
// trocou de metodo) ou `overdue` (o QR imediato do Pix venceu sem pagamento e
// o webhook marcou o atraso), sempre SEM assinatura e parado ha mais de 24h.
// Nesse ponto a sessao de cartao (60 min) e o QR do Pix (1h) ja venceram.
//
// Regra do PRD: so se apaga o que NUNCA valeu. Antes de apagar:
//   - sem conta LinkedIn e sem chave de API;
//   - objeto do Asaas morto E sem nenhuma cobranca com dinheiro
//     (encerrarCheckout).
// Na duvida (Asaas sem resposta, status desconhecido), mantem e so sinaliza.
// Apagar o tenant leva junto, em cascata, o vinculo e as credenciais do painel.

const IDADE_MINIMA_MS = 24 * 60 * 60 * 1000;
// Workers Free: 50 subrequests por invocacao. Cada pendente custa ate 7 (3
// selects, ate 3 chamadas ao Asaas, 1 escrita) e a busca 1: 6 cabem com folga.
const LOTE = 6;
const STATUS_FAXINA = 'in.(pending,canceled,overdue)';
// Autorizacao de Pix Automatico que nunca vai debitar.
const PIX_MORTO = new Set(['CANCELLED', 'EXPIRED', 'REFUSED']);
// Cobranca sem dinheiro. Qualquer outro status (paga, estornada, em analise)
// prova que o checkout valeu.
const SEM_DINHEIRO = new Set(['PENDING', 'OVERDUE']);

export interface PendenteRow {
  tenant_id: string;
  payment_method: string | null;
  asaas_customer_id: string | null;
  asaas_checkout_id: string | null;
  asaas_authorization_id: string | null;
}

const SELECT_PENDENTE =
  'tenant_id,payment_method,asaas_customer_id,asaas_checkout_id,asaas_authorization_id';

// Vinculo pendente dono de uma sessao de cartao ou de uma autorizacao Pix (o
// lock do checkout guarda so esse id).
export async function pendentePorAncora(
  env: Env,
  ancora: { metodo: 'card' | 'pix_automatic'; id: string },
): Promise<PendenteRow | null> {
  const coluna = ancora.metodo === 'card' ? 'asaas_checkout_id' : 'asaas_authorization_id';
  const rows = await supabaseSelect<PendenteRow>(env, 'billing_subscriptions', {
    [coluna]: `eq.${ancora.id}`,
    payment_method: `eq.${ancora.metodo}`,
    status: 'eq.pending',
    asaas_subscription_id: 'is.null',
    select: SELECT_PENDENTE,
    limit: '1',
  });
  return rows[0] ?? null;
}

// Garante que o objeto do Asaas de um checkout pendente nao cobra mais nada e
// nunca recebeu dinheiro. true = pode descartar. Qualquer duvida = false.
export async function encerrarCheckout(env: Env, p: PendenteRow): Promise<boolean> {
  if (p.payment_method === 'card' && p.asaas_checkout_id) {
    // Nao existe GET da sessao de checkout (404 no real em 2026-09-10).
    // Cancelar primeiro: sessao viva morre aqui ('ok'); vencida, cancelada ou
    // paga recusa com 4xx ('recusado'). Sem resposta, 5xx ou 429 ('falhou') a
    // sessao pode seguir viva e pagavel: nao sei = nao encerra (review F2.27;
    // senao nasciam duas assinaturas no mesmo cartao). Depois, a prova: nenhuma
    // cobranca nasceu dela. No cartao ate cobranca pendente conta, porque ela
    // so existe se o pagador enviou o cartao.
    if ((await cancelCardCheckout(env, p.asaas_checkout_id)) === 'falhou') return false;
    const cobrancas = await listPayments(env, { checkoutSession: p.asaas_checkout_id }, 1).catch(
      () => null,
    );
    return cobrancas !== null && cobrancas.length === 0;
  }
  if (p.payment_method === 'pix_automatic' && p.asaas_authorization_id && p.asaas_customer_id) {
    const status = await pixAutomaticAuthorizationStatus(env, p.asaas_authorization_id).catch(
      () => null,
    );
    // So segue com CREATED (QR ainda nao autorizado) ou autorizacao morta.
    // ACTIVE = o pagador autorizou (cliente de verdade); null ou status
    // desconhecido = nao sei. Em nenhum desses se cancela nada.
    if (status !== 'CREATED' && !(status && PIX_MORTO.has(status))) return false;
    const cobrancas = await listPayments(env, { customer: p.asaas_customer_id }, 10).catch(
      () => null,
    );
    if (cobrancas === null || cobrancas.some((x) => !SEM_DINHEIRO.has(x.status))) return false;
    if (status === 'CREATED') {
      return cancelPixAutomaticAuthorization(env, p.asaas_authorization_id).catch(() => false);
    }
    return true;
  }
  return false;
}

async function nuncaValeu(env: Env, tenantId: string): Promise<boolean> {
  const [contas, chaves] = await Promise.all([
    supabaseSelect<{ id: string }>(env, 'connected_accounts', {
      tenant_id: `eq.${tenantId}`,
      select: 'id',
      limit: '1',
    }),
    supabaseSelect<{ id: string }>(env, 'api_keys', {
      tenant_id: `eq.${tenantId}`,
      select: 'id',
      limit: '1',
    }),
  ]);
  return !contas[0] && !chaves[0];
}

// Reconfere na hora de apagar (review F2.27): o operador pode ter refeito o
// vinculo (billing:subscribe grava assinatura e metodo `pix`) enquanto as
// checagens acima rodavam, e o delete em cascata levaria o vinculo novo junto.
async function aindaAbandonado(env: Env, tenantId: string, limite: string): Promise<boolean> {
  const rows = await supabaseSelect<{ tenant_id: string }>(env, 'billing_subscriptions', {
    tenant_id: `eq.${tenantId}`,
    status: STATUS_FAXINA,
    payment_method: 'in.(card,pix_automatic)',
    provider: 'eq.asaas',
    asaas_subscription_id: 'is.null',
    updated_at: `lt.${limite}`,
    select: 'tenant_id',
    limit: '1',
  });
  return rows.length > 0;
}

export async function limparCheckoutsAbandonados(
  env: Env,
): Promise<{ removidos: number; mantidos: number }> {
  if (!env.ASAAS_API_KEY) {
    return { removidos: 0, mantidos: 0 };
  }
  const limite = new Date(Date.now() - IDADE_MINIMA_MS).toISOString();
  // updated_at, nao created_at: um vinculo que o operador refez (billing:
  // subscribe) ou que acabou de ser cancelado conta a partir da ultima mudanca.
  const pendentes = await supabaseSelect<PendenteRow>(env, 'billing_subscriptions', {
    status: STATUS_FAXINA,
    payment_method: 'in.(card,pix_automatic)',
    provider: 'eq.asaas',
    asaas_subscription_id: 'is.null',
    updated_at: `lt.${limite}`,
    order: 'updated_at.asc',
    select: SELECT_PENDENTE,
    limit: String(LOTE),
  });

  let removidos = 0;
  let mantidos = 0;
  for (const p of pendentes) {
    try {
      // Banco antes do Asaas: tenant com conta ou chave nunca tem nada
      // cancelado.
      if (
        (await nuncaValeu(env, p.tenant_id)) &&
        (await encerrarCheckout(env, p)) &&
        (await aindaAbandonado(env, p.tenant_id, limite))
      ) {
        await supabaseDelete(env, 'tenants', { id: `eq.${p.tenant_id}` });
        removidos += 1;
        continue;
      }
    } catch (err) {
      // Um item com erro nao para a faxina dos outros. Mensagens internas sao
      // codigos (supabase_*_failed:<status>, asaas_*), sem segredo.
      console.error(`limpeza_erro: ${p.tenant_id} ${err instanceof Error ? err.message : 'erro'}`);
    }
    mantidos += 1;
    // So o uuid do tenant (nosso), nunca dado de cobranca ou pessoal.
    console.error(`limpeza_mantido: ${p.tenant_id}`);
    // Vai para o fim da fila e so volta a ser olhado em 24h: um pendente que
    // nao pode sair nunca trava os de tras.
    await supabaseUpdate(
      env,
      'billing_subscriptions',
      { tenant_id: `eq.${p.tenant_id}`, asaas_subscription_id: 'is.null' },
      { updated_at: new Date().toISOString() },
    ).catch(() => {});
  }
  if (removidos || mantidos) {
    console.log(`limpeza_checkouts removidos=${removidos} mantidos=${mantidos}`);
  }
  return { removidos, mantidos };
}

// ---------------------------------------------------------------------------
// Fim do periodo pago de quem cancelou (F2.37).
//
// Cancelar nao corta o acesso na hora: o cliente usa ate o fim do mes que ja
// pagou (`access_until`). Passou disso, a conta PAUSA, mesma regra da
// inadimplencia; 30 dias depois ela sai e a vaga volta (F2.45, abaixo).
//
// Roda no mesmo cron de hora em hora. Sem `access_until` (nunca pagou) nao ha
// periodo a respeitar, e esse caso ja e tratado pela faxina de checkouts.
// ---------------------------------------------------------------------------

interface CanceladoRow {
  tenant_id: string;
}

// Parte das contas ATIVAS, nao das assinaturas canceladas (auditoria
// 2026-12-17): as canceladas so crescem e continuam `canceled` depois de
// pausadas, entao um lote de 20 delas, sem ordem, ficava preso nos clientes
// antigos ja encerrados e o cancelado novo nunca era pausado. Contas ativas
// sao poucas (limitadas pelas vagas), e todas sao conferidas a cada hora.
const LOTE_TENANTS = 100;

export async function pausarAcessosVencidos(env: Env): Promise<number> {
  const ativas = await supabaseSelect<CanceladoRow>(env, 'connected_accounts', {
    status: 'eq.active',
    select: 'tenant_id',
  });
  const tenants = [...new Set(ativas.map((a) => a.tenant_id))];
  const agora = new Date().toISOString();
  const vencidos: CanceladoRow[] = [];
  for (let i = 0; i < tenants.length; i += LOTE_TENANTS) {
    const lote = tenants.slice(i, i + LOTE_TENANTS);
    vencidos.push(
      ...(await supabaseSelect<CanceladoRow>(env, 'billing_subscriptions', {
        tenant_id: `in.(${lote.join(',')})`,
        status: 'eq.canceled',
        access_until: `lt.${agora}`,
        select: 'tenant_id',
      })),
    );
  }

  let pausados = 0;
  for (const linha of vencidos) {
    try {
      const contas = await supabaseUpdate<{ id: string }>(
        env,
        'connected_accounts',
        { tenant_id: `eq.${linha.tenant_id}`, status: 'eq.active' },
        { status: 'paused' },
      );
      if (contas.length > 0) {
        pausados += contas.length;
        // So o uuid do tenant (nosso), como no resto da faxina.
        console.log(`acesso_encerrado: ${linha.tenant_id}`);
      }
    } catch (err) {
      console.error(
        `acesso_encerrado_erro: ${linha.tenant_id} ${err instanceof Error ? err.message : 'erro'}`,
      );
    }
  }
  return pausados;
}

// ---------------------------------------------------------------------------
// Vaga de quem cancelou (F2.45). A conta pausada continua existindo na origem,
// que cobra por conta conectada, e continua contando em seatsInUse: sem isto
// cada cancelamento prenderia uma vaga para sempre.
//
// 30 dias depois do fim do periodo pago a conta sai da origem e do nosso
// banco. Se o cliente quiser voltar, fala com a gente e conecta de novo. O tenant,
// a chave e o painel ficam: so a conta sai.
//
// Fail-safe: origem com erro mantem a linha (tenta de novo na proxima hora);
// conta da origem ligada a outro tenant nao e apagada em lugar nenhum.
// ---------------------------------------------------------------------------

export const CARENCIA_VAGA_MS = 30 * 24 * 60 * 60 * 1000;
// O cron divide 50 subrequests entre os jobs: aqui sao 2 buscas e, por conta
// olhada, ate 3 (dono, origem, banco). No maximo 2 chamadas a origem e 6
// contas olhadas por rodada: 2 + 6 + 2*2 = 12.
const LOTE_ORIGEM = 2;
const MAX_OLHADAS = 6;

interface TenantRow {
  tenant_id: string;
}

export async function liberarVagasDeCancelados(env: Env): Promise<number> {
  const limite = new Date(Date.now() - CARENCIA_VAGA_MS).toISOString();
  // A assinatura continua `canceled` depois que a vaga sai. Os mais recentes
  // vem primeiro: os antigos, ja liberados, ficam no fim da lista.
  const vencidos = await supabaseSelect<TenantRow>(env, 'billing_subscriptions', {
    status: 'eq.canceled',
    access_until: `lt.${limite}`,
    select: 'tenant_id',
    order: 'access_until.desc',
    limit: '200',
  });
  if (vencidos.length === 0) return 0;
  const contas = await supabaseSelect<ContaRow>(env, 'connected_accounts', {
    tenant_id: `in.(${vencidos.map((v) => v.tenant_id).join(',')})`,
    select: 'id,tenant_id,unipile_account_id',
    limit: '50',
  });
  // Ordem sorteada: uma conta que a origem recusa sempre (ou compartilhada)
  // nao pode ficar na frente de todas as outras toda hora.
  embaralhar(contas);

  let liberadas = 0;
  let chamadas = 0;
  for (const { id, tenant_id, unipile_account_id } of contas.slice(0, MAX_OLHADAS)) {
    if (chamadas >= LOTE_ORIGEM) break;
    try {
      const donos = await supabaseSelect<TenantRow>(env, 'connected_accounts', {
        unipile_account_id: `eq.${unipile_account_id}`,
        select: 'tenant_id',
      });
      if (donos.some((d) => d.tenant_id !== tenant_id)) {
        console.error(`vaga_conta_compartilhada: ${tenant_id}`);
        continue;
      }
      chamadas += 1;
      const res = await deleteAccount(env, unipile_account_id);
      if (!res.ok && res.status !== 404) {
        console.error(`vaga_origem_erro:${res.status} ${tenant_id}`);
        continue;
      }
      await supabaseDelete(env, 'connected_accounts', {
        id: `eq.${id}`,
        tenant_id: `eq.${tenant_id}`,
      });
      liberadas += 1;
      console.log(`vaga_liberada: ${tenant_id}`);
    } catch (err) {
      console.error(`vaga_erro: ${tenant_id} ${err instanceof Error ? err.message : 'erro'}`);
    }
  }
  return liberadas;
}

function embaralhar<T>(lista: T[]): void {
  for (let i = lista.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [lista[i], lista[j]] = [lista[j]!, lista[i]!];
  }
}

// ---------------------------------------------------------------------------
// Contas que sumiram na origem (F2.40). Quando uma conta deixa de existir la,
// nao chega webhook nenhum: o nosso banco continua dizendo "ativa", o painel
// mostra tudo verde e a chave do cliente falha a cada chamada, sem explicacao
// em lugar nenhum. Achado em 2026-09-21, com duas contas nesse estado.
//
// De hora em hora comparamos as nossas contas ativas com a lista que a origem
// reconhece e marcamos como desconectada quem sumiu. E o mesmo estado de quem
// teve a sessao derrubada, que o painel ja sabe explicar e oferecer reconexao.
//
// Fail-safe: qualquer duvida sobre a lista da origem (erro, lista vazia ou
// paginada) NAO marca nada. Marcar demais derrubaria cliente pagante, que e
// bem pior do que demorar uma hora a mais para perceber.
// ---------------------------------------------------------------------------

interface ContaRow {
  id: string;
  tenant_id: string;
  unipile_account_id: string;
}

interface ListaDeContas {
  items?: Array<{ id?: unknown }>;
  cursor?: unknown;
}

export async function conciliarContasSumidas(env: Env): Promise<number> {
  let corpo: ListaDeContas;
  try {
    const res = await listAccounts(env);
    if (!res.ok) {
      console.error(`conciliacao_origem_indisponivel:${res.status}`);
      return 0;
    }
    corpo = (await res.json()) as ListaDeContas;
  } catch {
    console.error('conciliacao_origem_indisponivel:rede');
    return 0;
  }

  const itens = Array.isArray(corpo.items) ? corpo.items : [];
  if (itens.length === 0) {
    // Lista vazia e indistinguivel de resposta quebrada, e concluir dela que
    // TODAS as contas sumiram seria o pior erro possivel aqui.
    console.error('conciliacao_lista_vazia');
    return 0;
  }
  if (corpo.cursor) {
    // Paginada: a conta que falta ver poderia ser justamente a do cliente.
    console.error('conciliacao_lista_paginada');
    return 0;
  }
  const naOrigem = new Set(
    itens.map((i) => i.id).filter((id): id is string => typeof id === 'string'),
  );

  const nossas = await supabaseSelect<ContaRow>(env, 'connected_accounts', {
    status: 'eq.active',
    select: 'id,tenant_id,unipile_account_id',
    limit: '200',
  });

  let marcadas = 0;
  for (const conta of nossas) {
    if (naOrigem.has(conta.unipile_account_id)) {
      continue;
    }
    try {
      const alteradas = await supabaseUpdate<{ id: string }>(
        env,
        'connected_accounts',
        { id: `eq.${conta.id}`, status: 'eq.active' },
        { status: 'disconnected' },
      );
      if (alteradas.length > 0) {
        marcadas += 1;
        // So o uuid do tenant (nosso), como no resto da faxina.
        console.log(`conta_sumiu_na_origem: ${conta.tenant_id}`);
      }
    } catch (err) {
      console.error(
        `conciliacao_erro: ${conta.tenant_id} ${err instanceof Error ? err.message : 'erro'}`,
      );
    }
  }
  return marcadas;
}
