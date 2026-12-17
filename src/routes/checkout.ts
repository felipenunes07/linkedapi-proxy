import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, Variables } from '../types';
import { listAccounts } from '../lib/unipile';
import { supabaseRpcSelect, supabaseInsert, supabaseDelete, supabaseSelect, supabaseUpdate } from '../lib/supabase';
import { attemptKey, bumpAttempts } from '../lib/throttle';
import { hashApiKey } from '../lib/hash';
import { randomHex32 } from '../lib/random';
import { linkDeCheckout } from '../lib/cakto';
import { PROVEDORES, provedorDeVenda, type NomeProvedor } from '../lib/pagamentos';
import { apenasDigitos, documentoValido, emailValido } from '../lib/documento';
import {
  createCustomer,
  createPixAutomaticAuthorization,
  cancelPixAutomaticAuthorization,
  createCardCheckout,
  cancelCardCheckout,
} from '../lib/asaas';
import { encerrarCheckout, pendentePorAncora } from '../lib/limpeza';
import {
  consumirSeatToken,
  createPortalToken,
  resolvePortalToken,
  garantirGrupo,
  lerSeatToken,
  portalUrl,
  seatsInUse,
} from '../lib/portal';

// Checkout proprio (F2.14, reformulado em F2.18 e F2.25): o cliente assina com
// PIX AUTOMATICO na nossa tela ou com CARTAO RECORRENTE no checkout hospedado
// do Asaas.
//
// Por que o cartao nao e digitado aqui: o Asaas nao oferece tokenizacao de
// cartao no navegador e exige SAQ-D de quem digita cartao em pagina propria.
// Pix nao e cartao, entao o Pix fica FORA do escopo PCI, com a nossa marca na
// tela E com cobranca automatica (o pagador autoriza uma vez no QR e o Asaas
// debita sozinho nos meses seguintes). No cartao so criamos a sessao hospedada;
// nenhum dado de cartao passa por aqui.
//
// Rota PUBLICA que escreve no banco e cria registro financeiro. Camadas (todas
// vindas do security review; cada uma fecha um abuso real):
//   1. FAIL-CLOSED: sem KV responde 500; sem ASAAS_API_KEY a rota nem existe.
//   2. CONTENT-TYPE application/json exigido. Sem isso um POST cross-site com
//      text/plain e "simple request": nao dispara preflight, o CORS nao ve, e
//      o handler executa no IP de cada visitante de um site malicioso.
//   3. THROTTLE por IP (checado e retornado ANTES de tocar o contador global,
//      senao um IP abusivo derruba as vendas do dia), GLOBAL e por DOCUMENTO
//      hasheado.
//   4. DOCUMENTO validado por modulo 11: lixo nunca vira tenant nem requisicao.
//   5. LOCK de idempotencia por e-mail+documento, liberado em toda falha.
//      Depois da venda criada ele guarda o objeto do Asaas: uma nova tentativa
//      com os mesmos dados ENCERRA o checkout anterior antes de abrir outro.
//   6. CAPACIDADE: nao vender seat que a conta-mestra nao tem.
//   7. ORDEM: cliente (nao cobra) -> tenant -> autorizacao (cobra) -> vinculo.
//      Se o vinculo falhar, a autorizacao e CANCELADA: cliente cobrado sem
//      vinculo seria irrecuperavel pelo webhook.
//   8. A resposta carrega SO o QR e o token do painel do PROPRIO comprador
//      (F2.20: e com ele que o cliente conecta o LinkedIn e gera a chave,
//      sem operador). Nunca tenant_id, ids do Asaas ou segredos nossos.

const MAX_ATTEMPTS_PER_IP = 10;
const MAX_ATTEMPTS_GLOBAL = 60;
// 5 (era 3): cada nova tentativa agora cria uma sessao nova (a anterior e
// encerrada), e o fluxo legitimo "Pix -> cartao -> voltei do Asaas" ja usa 3.
const MAX_ATTEMPTS_PER_DOC = 5;
const LOCK_TTL_SECONDS = 15 * 60;
const DEFAULT_PRICE_BRL = 67;
const DEFAULT_SEAT_CAP = 10;
// Validade do QR do Pix Automatico (immediateQrCode.expirationSeconds em
// lib/asaas.ts). Checkout pendente dentro dela ainda "segura" um seat.
const PIX_VALIDADE_MS = 60 * 60 * 1000;

const MAX_NAME = 100;
const MAX_EMAIL = 150;
const SEAT_TOKEN_FORMAT = /^lk_seat_[0-9a-f]{64}$/;
const MAX_PORTAL_TOKEN = 200;

interface TenantRow {
  id: string;
}

type Ctx = Context<{ Bindings: Env; Variables: Variables }>;

// O que a rota ja validou (dados, assento, trava, capacidade) e entrega ao
// gateway que vai vender.
interface Pedido {
  nome: string;
  email: string;
  documento: string;
  metodo: 'pix_automatic' | 'card';
  assento: { tenantId: string; groupId: string } | null;
  seatToken: string | null;
  preco: number;
  period: 'monthly' | 'annual';
  kv: KVNamespace;
  lockKey: string;
  liberarLock: () => Promise<void>;
}

// Prefixo do lock quando a venda foi pela Cakto: guarda o callback do link.
const LOCK_CAKTO = 'cakto:';

// Texto da cobranca no Asaas. Neutro de proposito: o nome do produto ainda e
// provisorio. O Pix Automatico aceita no maximo 35 caracteres.
const DESCRICAO_PLANO = 'Plano mensal 1 conta LinkedIn';

// Depois da venda criada, o lock guarda o objeto do Asaas pela validade dele
// (sessao de cartao: 60 min; QR do Pix Automatico: 1h). Formato `card:<id>` ou
// `pix:<id>`: so ids, nada secreto. O valor '1' e uma requisicao em andamento.
const ANCORA_LOCK_TTL_SECONDS = 60 * 60;

type Ancora = { metodo: 'card' | 'pix_automatic'; id: string };

function lerLock(valor: string): Ancora | null {
  const corte = valor.indexOf(':');
  if (corte <= 0 || corte === valor.length - 1) return null;
  const tipo = valor.slice(0, corte);
  const id = valor.slice(corte + 1);
  if (tipo === 'card') return { metodo: 'card', id };
  if (tipo === 'pix') return { metodo: 'pix_automatic', id };
  return null;
}

// Encerra o checkout anterior do MESMO cliente (review F2.25, #5). So devolve
// true com o objeto do Asaas morto e comprovadamente sem pagamento. O vinculo
// vira `canceled`: libera o seat na hora e a faxina apaga o tenant em 24h (com
// as mesmas checagens). Se, por corrida, uma cobranca dele ainda chegar, o
// /hooks/billing continua achando o tenant pela ancora e ativa.
async function encerrarAnterior(env: Env, anterior: Ancora): Promise<boolean> {
  const linha = await pendentePorAncora(env, anterior);
  if (!linha || !(await encerrarCheckout(env, linha))) return false;
  const alterados = await supabaseUpdate<{ tenant_id: string }>(
    env,
    'billing_subscriptions',
    { tenant_id: `eq.${linha.tenant_id}`, status: 'eq.pending' },
    { status: 'canceled', updated_at: new Date().toISOString() },
  );
  // Nenhuma linha mudou: o webhook ativou esse vinculo no meio do caminho (o
  // cliente acabou de pagar). Nao abre outro checkout por cima (review F2.27).
  return alterados.length > 0;
}

// Sessao do painel do comprador (F2.20). Falha aqui NAO desfaz a venda: a
// cobranca ja esta vinculada e o acesso sai no e-mail de boas-vindas (ou pelo
// portal:link do operador).
async function criarSessaoDoComprador(
  env: Env,
  tenantId: string,
): Promise<{ token: string; expires_at: string } | null> {
  try {
    const criado = await createPortalToken(env, tenantId);
    return { token: criado.token, expires_at: criado.expiresAt };
  } catch {
    console.error('checkout_portal_token_failed');
    return null;
  }
}

export const checkout = new Hono<{ Bindings: Env; Variables: Variables }>();

function anualDisponivel(env: Env): boolean {
  const price = Number(env.ANNUAL_PLAN_PRICE_BRL);
  return Boolean(env.CAKTO_ANNUAL_OFFER_ID && env.CAKTO_ANNUAL_OFFER_ID !== env.CAKTO_OFFER_ID &&
    Number.isFinite(price) && price > 0);
}

checkout.get('/config', (c) => {
  const provider = provedorDeVenda(c.env);
  if (!provider || !PROVEDORES[provider].vendaConfigurada(c.env)) return c.json({ error: 'not_found' }, 404);
  const annual = provider === 'cakto' && anualDisponivel(c.env);
  c.header('Cache-Control', 'no-store');
  return c.json({ data: { provider, annual, annual_price: annual ? Number(c.env.ANNUAL_PLAN_PRICE_BRL) : null } });
});

checkout.post('/', async (c) => {
  // Quem vende e configuracao (PAYMENT_PROVIDER, padrao Asaas). Gateway sem
  // credencial completa, ou nome desconhecido: a rota nem existe.
  const provedor = provedorDeVenda(c.env);
  if (!provedor || !PROVEDORES[provedor].vendaConfigurada(c.env)) {
    return c.json({ error: 'not_found' }, 404);
  }
  const kv = c.env.RATE_LIMIT;
  if (!kv) {
    return c.json({ error: 'rate_limit_unavailable' }, 500);
  }

  const contentType = (c.req.header('content-type') ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return c.json({ error: 'invalid_content_type' }, 415);
  }

  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const porIp = await bumpAttempts(kv, attemptKey('checkout-ip', ip));
  if (porIp > MAX_ATTEMPTS_PER_IP) {
    return c.json({ error: 'rate_limited' }, 429);
  }
  const global = await bumpAttempts(kv, attemptKey('checkout-global', 'all'));
  if (global > MAX_ATTEMPTS_GLOBAL) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const { name, email, cpf_cnpj, payment_method, seat_token, period = 'monthly' } = (body ?? {}) as Record<
    string,
    unknown
  >;

  if (period !== 'monthly' && period !== 'annual') return c.json({ error: 'invalid_period' }, 400);
  if (period === 'annual' && (provedor !== 'cakto' || !anualDisponivel(c.env))) {
    return c.json({ error: 'annual_unavailable' }, 409);
  }
  if (provedor === 'cakto' && seat_token !== undefined) return c.json({ error: 'extra_seat_unavailable' }, 400);

  // F2.25: Pix Automatico (padrao) ou cartao recorrente no checkout HOSPEDADO
  // do Asaas. Qualquer outro valor e recusado antes de tocar em qualquer coisa.
  const metodo =
    payment_method === undefined || payment_method === 'pix_automatic'
      ? 'pix_automatic'
      : payment_method === 'card'
        ? 'card'
        : null;
  if (!metodo) {
    return c.json({ error: 'invalid_payment_method' }, 400);
  }

  if (typeof name !== 'string' || name.trim().length < 2 || name.length > MAX_NAME) {
    return c.json({ error: 'invalid_name' }, 400);
  }
  if (typeof email !== 'string' || email.length > MAX_EMAIL || !emailValido(email.trim())) {
    return c.json({ error: 'invalid_email' }, 400);
  }
  // Normalizado uma vez: o mesmo valor vai para o lock, o Asaas e o
  // tenants.contact_email (onde o "entrar no painel" procura).
  const emailNorm = email.trim().toLowerCase();
  if (typeof cpf_cnpj !== 'string') {
    return c.json({ error: 'invalid_document' }, 400);
  }
  const documento = apenasDigitos(cpf_cnpj);
  if (!documentoValido(documento)) {
    return c.json({ error: 'invalid_document' }, 400);
  }

  // ASSENTO ADICIONAL (F2.29): com um seat_token valido, esta venda cria mais
  // um assento DENTRO do grupo de quem pediu no painel, em vez de uma conta
  // solta. O token e a unica coisa que forma grupo: e de uso unico, so nasce
  // em rota autenticada e so e lido aqui (nunca por e-mail igual).
  //
  // O token NAO basta (review F2.31): a sessao que o gerou tem que vir junto,
  // no X-PORTAL-TOKEN. Sem isso, quem pusesse a mao num seat_token vivo criava
  // um assento no grupo da vitima, recebia a sessao dele na resposta e, pelo
  // /portal/switch, caia na conta da vitima sem pagar nada. Com a sessao
  // exigida, o token sozinho nao vale: quem ja a tem e o proprio dono.
  if (seat_token !== undefined && typeof seat_token !== 'string') {
    return c.json({ error: 'invalid_seat_token' }, 400);
  }
  let assento: { tenantId: string; groupId: string } | null = null;
  if (typeof seat_token === 'string') {
    if (!SEAT_TOKEN_FORMAT.test(seat_token)) {
      return c.json({ error: 'invalid_seat_token' }, 400);
    }
    const sessaoToken = c.req.header('X-PORTAL-TOKEN') ?? '';
    const sessao =
      sessaoToken.length > 0 && sessaoToken.length <= MAX_PORTAL_TOKEN
        ? await resolvePortalToken(c.env, sessaoToken)
        : null;
    assento = await lerSeatToken(c.env, seat_token);
    if (
      !assento ||
      !sessao ||
      'motivo' in sessao ||
      sessao.session.tenantId !== assento.tenantId
    ) {
      return c.json({ error: 'invalid_seat_token' }, 401);
    }
  }

  // O lock e por INTENCAO, nao so por pessoa: no assento adicional ele e do
  // TOKEN, senao a segunda compra cairia no lock da primeira e encerraria a
  // venda que ja esta de pe (review F2.25, #5, que existe para "recarreguei a
  // pagina", nao para "quero outra conta").
  //
  // Por token, e nao por grupo: com o lock do grupo, quem acabasse de pagar o
  // assento 2 ficaria uma hora sem conseguir contratar o 3o (a ancora do
  // checkout pago nao pode ser encerrada, e a resposta viraria 409). Cada
  // pedido do painel e uma intencao propria; o uso unico do token e o que
  // impede a mesma intencao virar duas vendas.
  const lockKey = assento
    ? `checkout:seat:lock:${await hashApiKey(seat_token as string)}`
    : `checkout:lock:${await hashApiKey(`${emailNorm}|${documento}`)}`;
  // Chaves de KV nunca carregam dado pessoal em claro: sempre o hash.
  const chaveDoc = attemptKey('checkout-doc', await hashApiKey(documento));
  const lockAtual = await kv.get(lockKey);
  if (lockAtual) {
    // Review F2.25 (#5): o mesmo cliente tentando de novo (recarregou a
    // pagina, voltou do Asaas pelo "cancelar", trocou Pix <-> cartao). Nunca
    // duas cobrancas vivas: o checkout anterior e ENCERRADO no Asaas, e
    // comprovado sem pagamento, antes de nascer outro. Requisicao ainda em
    // andamento, checkout pago ou sem como conferir: 409.
    // Cakto: o link nao morre (nao ha sessao para encerrar), entao a nova
    // tentativa recebe o MESMO link, sem tenant nem vinculo novos.
    if (lockAtual.startsWith(LOCK_CAKTO)) {
      return reabrirCakto(c, lockAtual.slice(LOCK_CAKTO.length), period);
    }
    const anterior = lerLock(lockAtual);
    if (!anterior) {
      return c.json({ error: 'checkout_in_progress' }, 409);
    }
    // Review F2.27: quem ja esgotou o teto do dia nao pode matar o checkout
    // vivo que tem e sair sem nenhum. Confere o teto (sem contar) ANTES.
    if (Number((await kv.get(chaveDoc)) ?? '0') >= MAX_ATTEMPTS_PER_DOC) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    if (!(await encerrarAnterior(c.env, anterior).catch(() => false))) {
      return c.json({ error: 'checkout_in_progress' }, 409);
    }
  }

  // Teto por documento DEPOIS do lock: um 409 nao cria nada e nao consome
  // tentativa. Tudo o que cria cliente/cobranca e contado.
  const porDoc = await bumpAttempts(kv, chaveDoc);
  if (porDoc > MAX_ATTEMPTS_PER_DOC) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  await kv.put(lockKey, '1', { expirationTtl: LOCK_TTL_SECONDS });
  const liberarLock = () => kv.delete(lockKey).catch(() => {});

  const price = Number(period === 'annual' ? c.env.ANNUAL_PLAN_PRICE_BRL : c.env.PLAN_PRICE_BRL ?? DEFAULT_PRICE_BRL);
  if (!Number.isFinite(price) || price <= 0) {
    await liberarLock();
    return c.json({ error: 'internal_error' }, 500);
  }

  // Camada 6: nao vender seat que a conta-mestra nao tem. Conta quem ja tem
  // conta (ativa, pausada ou desconectada) E quem pagou e ainda vai conectar
  // (F2.21): senao o sold_out apareceria so depois do pagamento.
  const seatCap = Number(c.env.SEAT_CAP ?? DEFAULT_SEAT_CAP);
  try {
    const ocupados = await seatsInUse(c.env, {
      pendentesDesde: new Date(Date.now() - PIX_VALIDADE_MS).toISOString(),
    });
    if (Number.isFinite(seatCap) && ocupados >= seatCap) {
      console.error('checkout_sold_out');
      await liberarLock();
      return c.json({ error: 'sold_out' }, 503);
    }
  } catch {
    console.error('checkout_capacity_check_failed');
    await liberarLock();
    return c.json({ error: 'internal_error' }, 500);
  }

  return VENDAS[provedor](c, {
    nome: name.trim(),
    email: emailNorm,
    documento,
    metodo,
    assento,
    seatToken: typeof seat_token === 'string' ? seat_token : null,
    preco: price,
    period,
    kv,
    lockKey,
    liberarLock,
  });
});

// Venda pelo Asaas: Pix Automatico na nossa tela ou cartao no checkout
// hospedado (F2.14, F2.18, F2.25). Ordem: cliente (nao cobra) -> tenant ->
// autorizacao (cobra) -> vinculo.
async function venderAsaas(c: Ctx, pedido: Pedido): Promise<Response> {
  const {
    nome: name,
    email: emailNorm,
    documento,
    metodo,
    kv,
    lockKey,
    liberarLock,
    preco: price,
  } = pedido;

  // Passo 1 (so Pix): cliente no Asaas. NAO gera cobranca, entao e o lugar
  // certo para descobrir documento/e-mail recusados sem sujar o banco.
  //
  // No CARTAO quem cria o cliente e a pagina hospedada do Asaas: o checkout
  // deles NAO aceita cliente pre-criado (o campo `customer` e recusado mesmo
  // com id existente, confirmado no real em 2026-09-10). A ancora do cartao
  // passa a ser o id da sessao (asaas_checkout_id), nunca o cliente.
  let customerId: string | null = null;
  if (metodo === 'pix_automatic') {
    try {
      customerId = await createCustomer(c.env, {
        name: name.trim(),
        email: emailNorm,
        cpfCnpj: documento,
        externalReference: 'checkout',
        // Notificacao do Asaas desligada ate o primeiro pagamento: senao
        // qualquer um dispara cobranca por e-mail contra o CPF de um terceiro.
        notificationsEnabled: false,
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('asaas_customer_failed:400')) {
        await liberarLock();
        return c.json({ error: 'invalid_document' }, 400);
      }
      console.error(
        `checkout_customer_failed: ${err instanceof Error ? err.name : 'erro'}`,
      );
      await liberarLock();
      return c.json({ error: 'billing_unavailable' }, 502);
    }
  }

  // Passo 2: tenant.
  const tenantId = await criarTenant(c, pedido);
  if (tenantId instanceof Response) return tenantId;

  // CARTAO (F2.25): checkout hospedado do Asaas. O cartao e digitado LA; aqui
  // so criamos a sessao (nada e cobrado ate o pagador concluir) e devolvemos
  // a URL para o navegador ir ate ela.
  if (metodo === 'card') {
    const painel = portalUrl(c.env);
    if (!painel) {
      await supabaseDelete(c.env, 'tenants', { id: `eq.${tenantId}` }).catch(() => {});
      await liberarLock();
      return c.json({ error: 'billing_unavailable' }, 502);
    }
    const site = new URL(painel).origin;
    let sessao: { checkoutId: string; url: string };
    try {
      sessao = await createCardCheckout(c.env, {
        value: price,
        description: DESCRICAO_PLANO,
        externalReference: tenantId,
        successUrl: `${painel}?pagamento=cartao`,
        cancelUrl: `${site}/#assinar`,
        expiredUrl: `${site}/#assinar`,
      });
    } catch (err) {
      await supabaseDelete(c.env, 'tenants', { id: `eq.${tenantId}` }).catch(() => {
        console.error(`checkout_orphan_tenant: ${tenantId}`);
      });
      console.error(
        `checkout_card_session_failed: ${err instanceof Error ? err.name : 'erro'}`,
      );
      await liberarLock();
      return c.json({ error: 'billing_unavailable' }, 502);
    }

    try {
      await supabaseInsert(c.env, 'billing_subscriptions', {
        tenant_id: tenantId,
        // Preenchido pelo webhook no 1o pagamento (o Asaas cria o cliente).
        asaas_customer_id: null,
        asaas_checkout_id: sessao.checkoutId,
        payment_method: 'card',
        status: 'pending',
        updated_at: new Date().toISOString(),
      });
    } catch {
      // Sem vinculo a cobranca seria irrecuperavel pelo webhook: cancela a
      // sessao antes que alguem pague (o id nao e segredo; e o fio para
      // reconciliar a mao se o cancelamento tambem falhar).
      const cancelamento = await cancelCardCheckout(c.env, sessao.checkoutId);
      console.error(
        `checkout_orphan_card_session: ${sessao.checkoutId} cancelamento=${cancelamento}`,
      );
      // Sem vinculo a faxina nunca acharia este tenant: sai agora.
      await supabaseDelete(c.env, 'tenants', { id: `eq.${tenantId}` }).catch(() => {
        console.error(`checkout_orphan_tenant: ${tenantId}`);
      });
      await liberarLock();
      return c.json({ error: 'billing_unavailable' }, 502);
    }

    // O lock passa a guardar a sessao pela vida dela: uma nova tentativa com
    // os mesmos dados encerra esta antes de abrir outra.
    await kv.put(lockKey, `card:${sessao.checkoutId}`, {
      expirationTtl: ANCORA_LOCK_TTL_SECONDS,
    });

    const portalCartao = await criarSessaoDoComprador(c.env, tenantId);
    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: true,
      data: { value: price, method: 'card', checkout_url: sessao.url, portal: portalCartao },
    });
  }

  if (!customerId) {
    // Nao acontece (o Pix sempre cria o cliente no passo 1); guarda de tipo.
    await liberarLock();
    return c.json({ error: 'internal_error' }, 500);
  }

  // Passo 3: autorizacao do Pix Automatico. A partir daqui existe cobranca.
  let authorizationId: string;
  let qr: { image: string; code: string; expires_at: string | null } | null;
  try {
    const resultado = await createPixAutomaticAuthorization(c.env, {
      customerId,
      value: price,
      description: DESCRICAO_PLANO,
      // contractId tem teto de 35 caracteres; o uuid sem hifens cabe em 32.
      contractId: tenantId.replace(/-/g, ''),
    });
    authorizationId = resultado.authorizationId;
    qr = resultado.qr;
  } catch (err) {
    // O tenant nasceu e nao chegou a valer (sem chave, sem conta, sem
    // cobranca): remover evita acumular lixo por erro transitorio.
    await supabaseDelete(c.env, 'tenants', { id: `eq.${tenantId}` }).catch(() => {
      console.error(`checkout_orphan_tenant: ${tenantId}`);
    });
    console.error(
      `checkout_authorization_failed: ${err instanceof Error ? err.name : 'erro'}`,
    );
    await liberarLock();
    return c.json({ error: 'billing_unavailable' }, 502);
  }

  // Passo 4: vinculo. E por ele que /hooks/billing acha o tenant quando a
  // cobranca chegar. Se falhar, desfaz a autorizacao: melhor nao vender do que
  // cobrar sem poder ativar.
  try {
    await supabaseInsert(c.env, 'billing_subscriptions', {
      tenant_id: tenantId,
      asaas_customer_id: customerId,
      asaas_authorization_id: authorizationId,
      payment_method: 'pix_automatic',
      status: 'pending',
      updated_at: new Date().toISOString(),
    });
  } catch {
    const cancelada = await cancelPixAutomaticAuthorization(
      c.env,
      authorizationId,
    ).catch(() => false);
    // O id da autorizacao NAO e segredo e e o unico fio para reconciliar a mao
    // caso o cancelamento tambem falhe.
    console.error(
      `checkout_orphan_authorization: ${authorizationId} cancelada=${cancelada}`,
    );
    // Sem vinculo a faxina nunca acharia este tenant: sai agora.
    await supabaseDelete(c.env, 'tenants', { id: `eq.${tenantId}` }).catch(() => {
      console.error(`checkout_orphan_tenant: ${tenantId}`);
    });
    await liberarLock();
    return c.json({ error: 'billing_unavailable' }, 502);
  }

  // Mesmo desenho do cartao: o lock guarda a autorizacao pela validade do QR.
  await kv.put(lockKey, `pix:${authorizationId}`, { expirationTtl: ANCORA_LOCK_TTL_SECONDS });

  // Passo 5 (F2.20): token do painel do comprador. A tela do checkout usa para
  // acompanhar o pagamento e abrir o painel (conectar LinkedIn, gerar chave).
  // Falha aqui NAO desfaz a venda: a cobranca ja esta vinculada e o link do
  // painel tambem sai no e-mail de boas-vindas (ou pelo portal:link).
  const portal = await criarSessaoDoComprador(c.env, tenantId);

  // Resposta carrega credencial (token do painel): nunca cachear.
  c.header('Cache-Control', 'no-store');
  return c.json({
    ok: true,
    data: { value: price, method: 'pix_automatic', pix: qr, portal },
  });
}

// Tenant do comprador, comum aos gateways. No assento adicional (F2.29) o
// token e queimado aqui. Falha devolve a resposta de erro, com o lock solto.
async function criarTenant(c: Ctx, pedido: Pedido): Promise<string | Response> {
  const { nome: name, email: emailNorm, assento, seatToken, liberarLock } = pedido;
  // Passo 2: tenant. No assento adicional, o token e queimado AQUI (uso unico,
  // condicional no banco): e o ultimo ponto antes de existir tenant novo, e
  // nenhuma corrida cria dois assentos com o mesmo token.
  if (assento && !(await consumirSeatToken(c.env, seatToken as string))) {
    await liberarLock();
    return c.json({ error: 'invalid_seat_token' }, 401);
  }
  let tenantId: string;
  try {
    const rows = await supabaseInsert<TenantRow>(c.env, 'tenants', {
      name: name.trim(),
      status: 'active',
      contact_email: emailNorm,
      ...(assento ? { group_id: assento.groupId } : {}),
    });
    const created = rows[0];
    if (!created?.id) {
      throw new Error('tenant_insert_no_row');
    }
    tenantId = created.id;
  } catch {
    console.error('checkout_tenant_failed');
    await liberarLock();
    return c.json({ error: 'internal_error' }, 500);
  }

  // O grupo tambem precisa ficar gravado no assento de ORIGEM: sem isso a
  // lista do painel enxergaria so os assentos novos. Condicional (is.null),
  // entao nao mexe em grupo que ja existe.
  if (assento) {
    await garantirGrupo(c.env, assento.tenantId, assento.groupId).catch(() => {
      console.error('checkout_seat_group_failed');
    });
  }
  return tenantId;
}

// Venda pela Cakto: o checkout e o link fixo da oferta, com um callback opaco
// que volta em todo webhook do pedido (docs.cakto.com.br, redirect pos
// pagamento). Pix, Pix Automatico e cartao sao escolhidos e digitados na pagina
// da Cakto: nada de pagamento passa por aqui, e a escolha de metodo da nossa
// tela nao se aplica. Nada e cobrado ate o comprador pagar la, entao nao ha
// objeto do gateway para desfazer se o vinculo falhar.
async function venderCakto(c: Ctx, pedido: Pedido): Promise<Response> {
  const tenantId = await criarTenant(c, pedido);
  if (tenantId instanceof Response) return tenantId;

  const ref = randomHex32();
  const offer = (pedido.period === 'annual' ? c.env.CAKTO_ANNUAL_OFFER_ID : c.env.CAKTO_OFFER_ID)!;
  let soldOut = false;
  try {
    const response = await listAccounts(c.env);
    if (!response.ok) throw new Error('capacity_unavailable');
    const master = await response.json<{ items?: {id?: string}[]; cursor?: string }>();
    if (!Array.isArray(master.items) || master.cursor || master.items.some((item) => typeof item?.id !== 'string' || !item.id)) {
      throw new Error('capacity_incomplete');
    }
    const rows = await supabaseRpcSelect<{ reserved: boolean }>(c.env, 'reserve_cakto_checkout', {
      p_tenant: tenantId, p_ref: ref, p_period: pedido.period, p_offer: offer, p_price: pedido.preco,
      p_cap: Number(c.env.SEAT_CAP ?? DEFAULT_SEAT_CAP), p_master_ids: master.items.map((item) => item.id),
    });
    soldOut = rows[0]?.reserved === false;
    if (rows[0]?.reserved !== true) throw new Error('reservation_failed');
  } catch {
    await supabaseDelete(c.env, 'tenants', { id: `eq.${tenantId}` }).catch(() => {
      console.error(`checkout_orphan_tenant: ${tenantId}`);
    });
    await pedido.liberarLock();
    if (soldOut) return c.json({ error: 'sold_out' }, 503);
    return c.json({ error: 'billing_unavailable' }, 502);
  }

  await pedido.kv.put(pedido.lockKey, `${LOCK_CAKTO}${ref}`, {
    expirationTtl: ANCORA_LOCK_TTL_SECONDS,
  });
  const portal = await criarSessaoDoComprador(c.env, tenantId);
  return respostaCakto(c, pedido.preco, offer, ref, portal);
}

function respostaCakto(
  c: Ctx,
  preco: number,
  offer: string,
  ref: string,
  portal: { token: string; expires_at: string } | null,
): Response {
  c.header('Cache-Control', 'no-store');
  return c.json({
    ok: true,
    data: { value: preco, method: 'cakto', checkout_url: linkDeCheckout(c.env, offer, ref), portal },
  });
}

// Nova tentativa do mesmo comprador com a venda pela Cakto ainda aberta: o
// mesmo link. SEM sessao do painel: quem so sabe e-mail e documento de alguem
// nao pode ganhar sessao do tenant que essa pessoa ainda vai pagar. Quem pagar
// recebe o acesso no e-mail de boas-vindas.
async function reabrirCakto(c: Ctx, ref: string, period: Pedido['period']): Promise<Response> {
  const linhas = await supabaseSelect<{ billing_period?: string; cakto_offer_id?: string; plan_price_brl?: number }>(c.env, 'billing_subscriptions', {
    provider: 'eq.cakto',
    cakto_ref: `eq.${ref}`,
    status: 'eq.pending',
    select: 'billing_period,cakto_offer_id,plan_price_brl',
    limit: '1',
  });
  if (!linhas[0]) {
    return c.json({ error: 'checkout_in_progress' }, 409);
  }
  const sub = linhas[0];
  if ((sub.billing_period ?? 'monthly') !== period) return c.json({ error: 'checkout_in_progress' }, 409);
  const offer = sub.cakto_offer_id ?? c.env.CAKTO_OFFER_ID;
  if (!offer) return c.json({ error: 'checkout_in_progress' }, 409);
  return respostaCakto(c, sub.plan_price_brl ?? Number(c.env.PLAN_PRICE_BRL ?? DEFAULT_PRICE_BRL), offer, ref, null);
}

const VENDAS: Record<NomeProvedor, (c: Ctx, pedido: Pedido) => Promise<Response>> = {
  asaas: venderAsaas,
  cakto: venderCakto,
};
