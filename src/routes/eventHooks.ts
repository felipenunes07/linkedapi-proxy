import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, Variables } from '../types';
import { supabaseSelect, supabaseUpdate } from '../lib/supabase';
import { secretsEqual } from '../lib/hash';
import { asRecord, pickString } from '../lib/sanitize';
import { getAccount } from '../lib/unipile';
import { createConnectLink, enviarBoasVindas } from '../lib/portal';
import { deliverWebhook } from '../lib/webhooks';
import { webhooksDoEvento, type WebhookEvent } from '../lib/clientWebhooks';
import { accountIdPublico } from '../lib/contas';
import {
  enableCustomerNotifications,
  getPayment,
  listPayments,
  STATUS_CONTESTADOS,
  STATUS_QUITADOS,
} from '../lib/asaas';
import { aplicarEfeitoDeAcesso, statusAoReativar, type EfeitoDeAcesso } from '../lib/billing';
import { confirmarRetorno } from '../lib/retornoCakto';
import { assinaturaValida, metodoDoPedido } from '../lib/cakto';
import { fireAndForget } from '../lib/async';
import { attemptKey, bumpAttempts } from '../lib/throttle';

// Hooks de evento (fase 2). Quatro rotas publicas, todas atras de secret
// compartilhado configurado na origem (fail-closed: sem o secret no env, a
// rota responde 500 e nada e processado):
//
//   POST /hooks/account-status   status de conta da origem (webhook registrado
//                                por webhook:register). Sessao caiu -> conta
//                                vira disconnected + notifica o tenant com um
//                                link de reconexao; voltou -> active.
//   POST /hooks/message-received eventos de mensagem da origem (nova, lida,
//                                reacao, editada, apagada, entregue) -> repassa
//                                aos webhooks do tenant que assinam aquele
//                                evento, sanitizado e assinado (HMAC).
//   POST /hooks/relation         conexao nova (convite aceito) -> idem.
//   POST /hooks/billing          eventos de cobranca (Asaas). Pagamento em
//                                atraso PAUSA as contas do tenant (nunca
//                                deleta); pagamento confirmado despausa.
//
// Nenhuma dessas rotas confia em ids do payload para decidir tenant: a conta/
// assinatura e resolvida no banco, e payload desconhecido vira 200 ignored.
// Nada de payload e logado.

type Ctx = Context<{ Bindings: Env; Variables: Variables }>;

interface AccountRow {
  id: string;
  tenant_id: string;
  status: string;
  unipile_account_id: string;
}

interface BillingRow {
  tenant_id: string;
  asaas_customer_id?: string | null;
  asaas_subscription_id?: string | null;
  payment_method?: string | null;
  status?: string | null;
  access_until?: string | null;
}

// Tetos de tentativa (janela diaria UTC, mesmos contadores KV do /hooks/connect).
// Por IP alto: os egress da origem concentram trafego legitimo (mensagens).
// Por entidade (conta/assinatura) segura loop de abuso com secret comprometido.
// F2.43: o hook de mensagens passou a receber tambem lida/entregue/reacao/
// edicao/remocao (varios eventos por mensagem), dai os tetos maiores.
const HOOK_IP_DAILY_LIMIT = 20000;
const ENTITY_DAILY_LIMITS = {
  'status-acct': 50, // mudancas de status de sessao por conta/dia
  'msg-acct': 8000, // eventos de mensagem por conta/dia
  'relation-acct': 500, // conexoes novas por conta/dia
  'billing-sub': 50, // eventos de cobranca por assinatura/dia
} as const;

// Gate padrao das rotas de hook: exige KV (fail-closed, como o rate limit),
// valida o secret compartilhado (hash-compare, timing-safe) e conta a
// tentativa por IP ANTES de tocar banco ou origem.
// naoTravar (so /hooks/billing): o Asaas entrega em fila SEQUENCIAL; qualquer
// resposta nao-2xx trava a fila inteira, com eventos nossos atras, e repetida
// faz o Asaas interromper a fila. Estourou o teto = descarta com 200 e sinaliza
// (review F2.27). A conta Asaas e compartilhada: o volume inclui outras vendas.
async function gate(
  c: Ctx,
  headerName: string,
  expected: string | undefined,
  naoTravar = false,
): Promise<Response | null> {
  const kv = c.env.RATE_LIMIT;
  if (!kv) {
    return c.json({ error: 'rate_limit_unavailable' }, 500);
  }
  if (!expected) {
    return c.json({ error: 'hook_unavailable' }, 500);
  }
  const provided = c.req.header(headerName);
  if (!provided || !(await secretsEqual(provided, expected))) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  if ((await bumpAttempts(kv, attemptKey('hook-ip', ip))) > HOOK_IP_DAILY_LIMIT) {
    if (naoTravar) {
      console.error('billing_throttled');
      return c.json({ ok: true, ignored: true });
    }
    return c.json({ error: 'rate_limited' }, 429);
  }
  return null;
}

// Teto por entidade (conta/assinatura), depois do parse do payload.
async function entityThrottled(
  c: Ctx,
  scope: keyof typeof ENTITY_DAILY_LIMITS,
  id: string,
): Promise<boolean> {
  const attempts = await bumpAttempts(
    c.env.RATE_LIMIT,
    attemptKey(scope, id),
  );
  return attempts > ENTITY_DAILY_LIMITS[scope];
}

async function readJson(c: Ctx): Promise<unknown | Response> {
  try {
    return await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
}

// Entrega um evento a cada webhook do tenant que o assina (F2.43). Best-effort
// e em paralelo: um endpoint lento do cliente nao atrasa os outros.
// Tenant suspenso nao recebe evento (filtro status=active). Todo evento leva
// o `account_id` publico da conta (F2.42): quem aponta o webhook de varias
// contas para a mesma URL sabe de qual delas veio cada evento.
async function notifyTenant(
  env: Env,
  tenantId: string,
  eventType: WebhookEvent,
  payload: Record<string, unknown>,
): Promise<void> {
  const rows = await supabaseSelect<{ id: string }>(env, 'tenants', {
    id: `eq.${tenantId}`,
    status: 'eq.active',
    select: 'id',
    limit: '1',
  });
  if (!rows[0]) return;
  const hooks = await webhooksDoEvento(env, tenantId, eventType);
  if (hooks.length === 0) return;
  const corpo = { account_id: await accountIdPublico(tenantId), ...payload };
  await Promise.all(
    hooks.map((h) => deliverWebhook(h.url, h.secret, eventType, corpo)),
  );
}

// Reconexao automatizada: gera um link de reconexao (mesmo desenho do
// connect:reconnect do operador: token de uso unico, so hash no banco) para
// incluir no evento ao tenant. Sem PUBLIC_BASE_URL configurada, retorna null e
// o evento sai sem link (o cliente reconecta pelo painel, ou o operador gera
// na mao). O link expira em 2h; o painel gera outro quando precisar. Sem
// voltarAoPainel: quem recebe este link e o usuario final do integrador, que
// nao tem sessao no nosso painel (review M5).
async function buildReconnectLink(
  env: Env,
  tenantId: string,
  unipileAccountId: string,
): Promise<string | null> {
  const link = await createConnectLink(env, tenantId, 'reconnect', unipileAccountId);
  return link?.url ?? null;
}

// Status vindos da origem que significam "sessao caiu" / "sessao ok".
const DOWN_STATUSES = new Set(['CREDENTIALS', 'DISCONNECTED', 'ERROR', 'STOPPED', 'DELETED']);
const UP_STATUSES = new Set(['OK', 'CREATION_SUCCESS', 'RECONNECTED', 'SYNC_SUCCESS']);

export const eventHooks = new Hono<{ Bindings: Env; Variables: Variables }>();

eventHooks.post('/account-status', async (c) => {
  const denied = await gate(c, 'x-hook-secret', c.env.ACCOUNT_STATUS_HOOK_SECRET);
  if (denied) return denied;

  const body = await readJson(c);
  if (body instanceof Response) return body;

  const status = asRecord(asRecord(body).AccountStatus);
  const accountId = pickString(status, 'account_id');
  const message = pickString(status, 'message');
  if (!accountId || !message) {
    return c.json({ error: 'invalid_payload' }, 400);
  }
  if (!DOWN_STATUSES.has(message) && !UP_STATUSES.has(message)) {
    return c.json({ ok: true, ignored: true });
  }

  if (await entityThrottled(c, 'status-acct', accountId)) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const rows = await supabaseSelect<AccountRow>(c.env, 'connected_accounts', {
    unipile_account_id: `eq.${accountId}`,
    select: 'id,tenant_id,status,unipile_account_id',
    limit: '1',
  });
  const account = rows[0];
  if (!account) {
    return c.json({ ok: true, ignored: true });
  }

  // Pausa (billing) nao muda por status de sessao; e os updates filtram o
  // status atual para serem idempotentes sob retry do webhook.
  if (DOWN_STATUSES.has(message) && account.status === 'active') {
    // Nunca confiar so no payload para derrubar uma conta (mesmo principio do
    // callback de conexao): se a origem disser que a sessao esta OK, ignora.
    // Origem inalcancavel = segue o payload (ele ja passou pelo secret).
    try {
      const upstream = await getAccount(c.env, accountId);
      if (upstream.ok) {
        const acc = asRecord(await upstream.json());
        const sources = Array.isArray(acc.sources) ? acc.sources : [];
        if (pickString(asRecord(sources[0]), 'status') === 'OK') {
          return c.json({ ok: true, ignored: true });
        }
      }
    } catch {
      // origem fora do ar: prossegue com o payload autenticado
    }

    await supabaseUpdate(
      c.env,
      'connected_accounts',
      { id: `eq.${account.id}`, status: 'eq.active' },
      { status: 'disconnected' },
    );
    fireAndForget(c, async () => {
      // Falha na geracao do link NUNCA pode engolir a notificacao: o cliente
      // precisa saber que a conta caiu mesmo sem link (achado I1 do review).
      let reconnectUrl: string | null = null;
      try {
        reconnectUrl = await buildReconnectLink(
          c.env,
          account.tenant_id,
          account.unipile_account_id,
        );
      } catch {
        console.error('reconnect_link_failed');
      }
      await notifyTenant(c.env, account.tenant_id, 'account.disconnected', {
        reconnect_url: reconnectUrl,
        reconnect_expires_in_hours: reconnectUrl ? 2 : null,
      });
    });
  } else if (UP_STATUSES.has(message) && account.status === 'disconnected') {
    // A sessao voltou, mas a inadimplencia continua valendo: conta que estava
    // desconectada no dia do atraso nao escapa da pausa (review F2.25, #3).
    const novo = await statusAoReativar(c.env, account.tenant_id);
    await supabaseUpdate(
      c.env,
      'connected_accounts',
      { id: `eq.${account.id}`, status: 'eq.disconnected' },
      { status: novo },
    );
    // A sessao voltou de fato: o integrador sempre fica sabendo, mesmo com a
    // conta pausada (a API responde 402 account_paused ate o pagamento). Sem
    // isso o ultimo evento dele seguiria sendo account.disconnected (F2.27).
    fireAndForget(c, () =>
      notifyTenant(c.env, account.tenant_id, 'account.reconnected', {}),
    );
  }

  return c.json({ ok: true });
});

// Conta ATIVA da origem, resolvida no banco. Desconhecida ou fora de operacao
// (pausada por inadimplencia, desconectada): nada e repassado ao cliente.
async function contaAtiva(c: Ctx, accountId: string): Promise<AccountRow | null> {
  const rows = await supabaseSelect<AccountRow>(c.env, 'connected_accounts', {
    unipile_account_id: `eq.${accountId}`,
    select: 'id,tenant_id,status,unipile_account_id',
    limit: '1',
  });
  const account = rows[0];
  return account && account.status === 'active' ? account : null;
}

// Evento de mensagem da origem -> o nosso. O webhook `messaging` da origem
// manda todos para a mesma URL e diz qual e em `event`. Sem `event` e
// message_received: era o unico que o registro de antes pedia.
const MESSAGE_EVENTS: Record<string, WebhookEvent> = {
  message_received: 'message.received',
  message_read: 'message.read',
  message_reaction: 'message.reaction',
  message_edited: 'message.edited',
  message_deleted: 'message.deleted',
  message_delivered: 'message.delivered',
};

eventHooks.post('/message-received', async (c) => {
  const denied = await gate(c, 'x-hook-secret', c.env.MESSAGE_HOOK_SECRET);
  if (denied) return denied;

  const body = await readJson(c);
  if (body instanceof Response) return body;

  const event = asRecord(body);
  const accountId = pickString(event, 'account_id');
  if (!accountId) {
    return c.json({ error: 'invalid_payload' }, 400);
  }
  const tipo = MESSAGE_EVENTS[pickString(event, 'event') ?? 'message_received'];
  if (!tipo) {
    return c.json({ ok: true, ignored: true });
  }
  if (await entityThrottled(c, 'msg-acct', accountId)) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const account = await contaAtiva(c, accountId);
  if (!account) {
    return c.json({ ok: true, ignored: true });
  }

  // Whitelist (mesma disciplina do sanitize.ts): nada de account_id nem campos
  // internos da origem no evento que sai para o cliente. A base e comum a
  // todos; cada tipo acrescenta so o que e dele.
  const base = {
    chat_id: pickString(event, 'chat_id'),
    message_id: pickString(event, 'message_id'),
    timestamp: pickString(event, 'timestamp'),
  };
  let payload: Record<string, unknown> = base;
  if (tipo === 'message.received') {
    const sender = asRecord(event.sender);
    payload = {
      chat_id: base.chat_id,
      message_id: base.message_id,
      text: pickString(event, 'message'),
      attendee_provider_id: pickString(sender, 'attendee_provider_id'),
      sender_name: pickString(sender, 'attendee_name'),
      timestamp: base.timestamp,
    };
  } else if (tipo === 'message.reaction') {
    const quem = asRecord(event.reaction_sender);
    payload = {
      ...base,
      reaction: pickString(event, 'reaction'),
      attendee_provider_id: pickString(quem, 'attendee_provider_id'),
      sender_name: pickString(quem, 'attendee_name'),
    };
  } else if (tipo === 'message.edited') {
    payload = { ...base, text: pickString(event, 'message') };
  }

  fireAndForget(c, () => notifyTenant(c.env, account.tenant_id, tipo, payload));

  return c.json({ ok: true });
});

// Conexao nova no LinkedIn (F2.43): alguem aceitou o convite da conta. Vem do
// webhook `users` da origem (evento new_relation), que NAO e em tempo real: a
// origem consulta a rede em intervalos, e o evento pode chegar horas depois.
eventHooks.post('/relation', async (c) => {
  const denied = await gate(c, 'x-hook-secret', c.env.USERS_HOOK_SECRET);
  if (denied) return denied;

  const body = await readJson(c);
  if (body instanceof Response) return body;

  const event = asRecord(body);
  const accountId = pickString(event, 'account_id');
  if (!accountId) {
    return c.json({ error: 'invalid_payload' }, 400);
  }
  if ((pickString(event, 'event') ?? 'new_relation') !== 'new_relation') {
    return c.json({ ok: true, ignored: true });
  }
  if (await entityThrottled(c, 'relation-acct', accountId)) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const account = await contaAtiva(c, accountId);
  if (!account) {
    return c.json({ ok: true, ignored: true });
  }

  const payload = {
    provider_id: pickString(event, 'user_provider_id'),
    public_identifier: pickString(event, 'user_public_identifier'),
    name: pickString(event, 'user_full_name'),
    profile_url: pickString(event, 'user_profile_url'),
    picture_url: pickString(event, 'user_picture_url'),
  };

  fireAndForget(c, () => notifyTenant(c.env, account.tenant_id, 'relation.new', payload));

  return c.json({ ok: true });
});

// Eventos de pagamento -> status da assinatura + pausa/despausa das contas.
// CHECKOUT_PAID (F2.25): o checkout de cartao foi pago.
// PAYMENT_CHARGEBACK_REQUESTED (review F2.25): o pagador contestou a cobranca
// do cartao. Mesma regra do atraso: pausa, nunca deleta.
const BILLING_ACTIVE_EVENTS = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'CHECKOUT_PAID']);
// PAYMENT_REFUNDED (F2.44): estorno integral pausa como o atraso, salvo quando
// outra cobranca da mesma assinatura e do mesmo vencimento esta paga (era uma
// cobranca duplicada). Estorno parcial (PAYMENT_PARTIALLY_REFUNDED) e desconto
// e nao entra aqui. Igual ao `refund` da Cakto.
const BILLING_OVERDUE_EVENTS = new Set([
  'PAYMENT_OVERDUE',
  'PAYMENT_CHARGEBACK_REQUESTED',
  'PAYMENT_REFUNDED',
]);
// Assinatura encerrada, no painel do gateway ou no app do banco do cliente
// (F2.37). Antes disso nada disso era escutado: quem cancelasse por fora
// seguia usando, porque sem cobranca nova nao vem PAYMENT_OVERDUE e nada
// pausava. Cancelar NAO corta na hora: o acesso vale ate o fim do periodo
// pago (access_until), e a faxina pausa quando ele vencer.
const BILLING_CANCEL_EVENTS = new Set(['SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED']);

eventHooks.post('/billing', async (c) => {
  const denied = await gate(c, 'asaas-access-token', c.env.ASAAS_HOOK_TOKEN, true);
  if (denied) return denied;

  const body = await readJson(c);
  if (body instanceof Response) return body;

  const raiz = asRecord(body);
  const event = pickString(raiz, 'event');
  if (!event) {
    return c.json({ error: 'invalid_payload' }, 400);
  }
  // Cobranca (PAYMENT_*) ou checkout pago (CHECKOUT_PAID, cartao). O payload so
  // fornece CHAVES DE BUSCA; a identidade do tenant vem sempre do nosso banco.
  const payment = asRecord(raiz.payment);
  const checkout = asRecord(raiz.checkout);
  const paymentId = pickString(payment, 'id');
  const billingType = pickString(payment, 'billingType');
  const cartao = billingType === 'CREDIT_CARD';
  // Review F2.27: o CLIENTE so ancora cobranca PIX vinda de PAYMENT_* (lista de
  // permitidos, nao de proibidos). CHECKOUT_PAID resolve SO pela sessao: o
  // customer dele pode ser um cadastro reaproveitado por CPF numa venda alheia
  // da mesma conta Asaas.
  const clienteAncora = event !== 'CHECKOUT_PAID' && billingType === 'PIX';
  let subscriptionId = pickString(payment, 'subscription');
  let customerId = pickString(payment, 'customer') ?? pickString(checkout, 'customer');
  // Cartao (F2.25): a ancora e a sessao de checkout que NOS criamos. Vem em
  // payment.checkoutSession (quando o Asaas manda) e, no CHECKOUT_PAID, em
  // checkout.id. Sem ela no payload, e buscada no Asaas mais abaixo.
  let checkoutSession =
    pickString(payment, 'checkoutSession') ??
    (event === 'CHECKOUT_PAID' ? pickString(checkout, 'id') : undefined);

  // Review F2.25 (#1): no cartao, PAYMENT_RECEIVED e so a LIQUIDACAO (~30 dias
  // depois) de uma cobranca que ja chegou como CONFIRMED e ja ativou. Se
  // valesse, a liquidacao do mes 1 desfaria a pausa de um atraso do mes 2.
  if (event === 'PAYMENT_RECEIVED' && cartao) {
    return c.json({ ok: true, ignored: true });
  }

  // SUBSCRIPTION_*: o objeto que vem e a assinatura, nao a cobranca.
  const assinaturaDoEvento = asRecord(raiz.subscription);
  const cancelada = BILLING_CANCEL_EVENTS.has(event);
  if (cancelada) {
    subscriptionId ??= pickString(assinaturaDoEvento, 'id');
    customerId ??= pickString(assinaturaDoEvento, 'customer');
  }

  const goesActive = BILLING_ACTIVE_EVENTS.has(event);
  const goesOverdue = BILLING_OVERDUE_EVENTS.has(event);
  const chave = checkoutSession ?? subscriptionId ?? customerId ?? paymentId;
  if ((!goesActive && !goesOverdue && !cancelada) || !chave) {
    return c.json({ ok: true, ignored: true });
  }
  // Ordem de resolucao (review F2.25, B1):
  //   1. sessao de checkout (cartao): id que NOS criamos, unico no banco;
  //   2. assinatura ja conhecida;
  //   3. cliente, SO em cobranca PIX de tenant Pix Automatico: e o unico metodo
  //      em que o cliente do Asaas foi criado por nos. No cartao o cliente nasce
  //      na pagina do Asaas a partir do que o pagador digitou (e pode ser um
  //      cadastro reaproveitado por CPF), entao NUNCA serve de ancora.
  const buscar = async (filtro: Record<string, string>) =>
    (
      await supabaseSelect<BillingRow>(c.env, 'billing_subscriptions', {
        ...filtro,
        select: 'tenant_id,asaas_customer_id,asaas_subscription_id,payment_method,status,access_until',
        limit: '1',
      })
    )[0];
  let sub: BillingRow | undefined;
  if (checkoutSession) {
    sub = await buscar({ asaas_checkout_id: `eq.${checkoutSession}` });
  }
  if (!sub && subscriptionId) {
    sub = await buscar({ asaas_subscription_id: `eq.${subscriptionId}` });
  }
  if (!sub && customerId && clienteAncora) {
    // F2.29: com dois assentos do MESMO cliente (mesmo CPF, logo possivelmente
    // o mesmo cadastro no Asaas), o cliente deixa de ser ancora unica. Uma
    // linha so decide; mais de uma, so decide se exatamente uma ainda espera o
    // primeiro pagamento (as demais ja tem assinatura e casam pelo id dela,
    // acima). Empate NAO vira palpite: ativar o assento errado deixaria quem
    // pagou sem conta e quem nao pagou com conta.
    //
    // SEM `limit` (review F2.31): a unicidade tem que ser avaliada sobre o
    // conjunto inteiro. Com um teto de 2 linhas, "exatamente uma sem
    // assinatura" podia ser verdade na amostra e mentira no banco.
    //
    // `canceled` FORA (review F2.31, o achado que mais dói): a nova tentativa
    // do mesmo cliente (recarregou a pagina, trocou Pix por cartao; ate 5 por
    // dia) deixa a linha anterior `canceled` com o mesmo cliente do Asaas e
    // sem assinatura. Contando essas linhas, o primeiro pagamento de VERDADE
    // de quem tem um assento so ja chegava ambiguo, era ignorado e nada
    // reprocessava: cliente pago, assento nunca ativado.
    const candidatos = await supabaseSelect<BillingRow>(c.env, 'billing_subscriptions', {
      asaas_customer_id: `eq.${customerId}`,
      payment_method: 'eq.pix_automatic',
      status: 'in.(pending,active,overdue)',
      select: 'tenant_id,asaas_customer_id,asaas_subscription_id,payment_method,status,access_until',
    });
    if (candidatos.length === 1) {
      sub = candidatos[0];
    } else if (candidatos.length > 1) {
      const semAssinatura = candidatos.filter((x) => !x.asaas_subscription_id);
      if (semAssinatura.length === 1) {
        sub = semAssinatura[0];
      } else {
        // O dinheiro entrou e nada foi ativado: este e o log que o operador
        // usa para reconciliar a mao, entao leva os uuids dos candidatos
        // (nossos, nao do Asaas), como os sinais vizinhos ja fazem.
        console.error(
          `billing_ambiguous_customer: ${candidatos.map((x) => x.tenant_id).join(',')}`,
        );
        return c.json({ ok: true, ignored: true });
      }
    }
  }
  // Review F2.25 (#2): checkoutSession nao esta no payload DOCUMENTADO do
  // webhook. Cobranca que nao casou com nada: pergunta ao Asaas de qual sessao
  // ela veio (objeto oficial da cobranca, pelo id do evento ja autenticado).
  if (!sub && paymentId && !checkoutSession) {
    const real = await getPayment(c.env, paymentId).catch(() => null);
    if (real?.checkoutSession) {
      checkoutSession = real.checkoutSession;
      sub = await buscar({ asaas_checkout_id: `eq.${real.checkoutSession}` });
      subscriptionId ??= real.subscription;
      customerId ??= real.customer;
    }
  }
  if (!sub) {
    // Assinatura que nao conhecemos: confirma e sinaliza (sem ids no log).
    console.error('billing_unknown_subscription');
    return c.json({ ok: true, ignored: true });
  }

  // Teto por TENANT nosso, contado so depois de resolver: evento de outra venda
  // da conta nunca consome cota. Estourou = 200 e sinal, nunca 429 (a fila do
  // Asaas e sequencial; ver gate). Review F2.27.
  if (await entityThrottled(c, 'billing-sub', sub.tenant_id)) {
    console.error(`billing_throttled: ${sub.tenant_id}`);
    return c.json({ ok: true, ignored: true });
  }

  // CHECKOUT_PAID traz so a sessao: assinatura e cliente vem da cobranca que
  // ela gerou (sem eles, o mes 2 do cartao nao acharia o tenant).
  if (event === 'CHECKOUT_PAID' && checkoutSession && (!subscriptionId || !customerId)) {
    const cobrancas = await listPayments(c.env, { checkoutSession }, 1).catch(() => null);
    const primeira = cobrancas?.[0];
    if (primeira) {
      subscriptionId ??= primeira.subscription;
      customerId ??= primeira.customer;
    }
  }

  // Nunca SOBRESCREVER o vinculo: uma assinatura diferente da ja gravada e
  // conflito (ex.: segunda assinatura do mesmo cliente), nunca troca
  // silenciosa. Sinal interno so com o uuid do tenant (nosso).
  if (
    subscriptionId &&
    sub.asaas_subscription_id &&
    sub.asaas_subscription_id !== subscriptionId
  ) {
    console.error(`billing_subscription_conflict: ${sub.tenant_id}`);
    return c.json({ ok: true, ignored: true });
  }

  // Preenche os ids que ainda faltam (Pix Automatico so revela a assinatura
  // depois da autorizacao; no cartao o Asaas cria o cliente). Filtro is.null:
  // sob corrida, quem chega depois nao troca o que o primeiro gravou.
  if (subscriptionId && !sub.asaas_subscription_id) {
    await supabaseUpdate(
      c.env,
      'billing_subscriptions',
      { tenant_id: `eq.${sub.tenant_id}`, asaas_subscription_id: 'is.null' },
      { asaas_subscription_id: subscriptionId },
    );
  }
  if (customerId && !sub.asaas_customer_id) {
    await supabaseUpdate(
      c.env,
      'billing_subscriptions',
      { tenant_id: `eq.${sub.tenant_id}`, asaas_customer_id: 'is.null' },
      { asaas_customer_id: customerId },
    );
  }

  // Review F2.25 (#1, ordem): o Asaas entrega em fila e reentrega; um evento
  // velho nunca vence o estado atual da cobranca.
  if (event === 'PAYMENT_OVERDUE' && paymentId) {
    // Atraso de uma cobranca que, no Asaas, ja foi QUITADA: evento velho.
    // Negativacao pedida, analise de risco, estorno ou chargeback nao contam
    // como quitada (review F2.27).
    const atual = await getPayment(c.env, paymentId).catch(() => null);
    if (atual && STATUS_QUITADOS.has(atual.status)) {
      console.error(`billing_overdue_stale: ${sub.tenant_id}`);
      return c.json({ ok: true, ignored: true });
    }
  }
  if (event === 'PAYMENT_REFUNDED') {
    // Duplicada so com prova: o Asaas mostra outra cobranca QUITADA do mesmo
    // vencimento. Asaas sem resposta ou sem vencimento = pausa (na duvida, o
    // estorno nao vira mes de graca; o proximo pagamento despausa).
    const assinatura = subscriptionId ?? sub.asaas_subscription_id ?? undefined;
    const vencimento =
      pickString(payment, 'dueDate') ??
      (paymentId
        ? ((await getPayment(c.env, paymentId).catch(() => null))?.dueDate ?? null)
        : null);
    const cobrancas =
      assinatura && vencimento
        ? await listPayments(c.env, { subscription: assinatura }, 50).catch(() => null)
        : null;
    const outraPaga = cobrancas?.some(
      (x) => x.id !== paymentId && x.dueDate === vencimento && STATUS_QUITADOS.has(x.status),
    );
    if (outraPaga) {
      console.error(`billing_refund_duplicate: ${sub.tenant_id}`);
      return c.json({ ok: true, ignored: true });
    }
  }
  if (goesActive && event !== 'CHECKOUT_PAID') {
    // Pagamento que NAO despausa (review F2.27):
    //   - outra cobranca da mesma assinatura VENCIDA com vencimento POSTERIOR
    //     ao desta (ex.: confirmacao atrasada do mes 1 depois do atraso do mes
    //     2). Vencida ANTERIOR nao segura: quem pagou o mes corrente volta a
    //     usar, senao o Asaas cobraria todo mes com a conta pausada;
    //   - contestacao (chargeback) ainda aberta na assinatura.
    // Asaas sem resposta: vale o evento (ele e autenticado). CHECKOUT_PAID e a
    // 1a cobranca de uma assinatura nova: nao ha o que conferir.
    const assinatura = subscriptionId ?? sub.asaas_subscription_id ?? undefined;
    if (assinatura) {
      const vencimentoPago =
        pickString(payment, 'dueDate') ??
        (paymentId
          ? ((await getPayment(c.env, paymentId).catch(() => null))?.dueDate ?? null)
          : null);
      const cobrancas = await listPayments(c.env, { subscription: assinatura }, 50).catch(
        () => null,
      );
      // Confirmacao reentregue de uma cobranca que ja foi estornada (F2.44):
      // evento velho, nao despausa.
      if (paymentId && cobrancas?.some((x) => x.id === paymentId && x.status === 'REFUNDED')) {
        console.error(`billing_paid_refunded: ${sub.tenant_id}`);
        return c.json({ ok: true, ignored: true });
      }
      if (cobrancas?.some((x) => STATUS_CONTESTADOS.has(x.status))) {
        console.error(`billing_chargeback_open: ${sub.tenant_id}`);
        return c.json({ ok: true, ignored: true });
      }
      if (
        vencimentoPago &&
        cobrancas?.some(
          (x) => x.status === 'OVERDUE' && x.dueDate !== null && x.dueDate > vencimentoPago,
        )
      ) {
        console.error(`billing_still_overdue: ${sub.tenant_id}`);
        return c.json({ ok: true, ignored: true });
      }
    }
  }
  if (cancelada) {
    await aplicarEfeitoDeAcesso(c.env, sub, { tipo: 'cancelado' });
    return c.json({ ok: true });
  }
  const estornado = event === 'PAYMENT_REFUNDED' || event === 'PAYMENT_CHARGEBACK_REQUESTED';
  const efeito: EfeitoDeAcesso = estornado
    ? { tipo: 'estornado' }
    : goesOverdue
      ? { tipo: 'atrasado' }
      : { tipo: 'pago', vencimento: pickString(payment, 'dueDate') ?? null };
  if (!(await aplicarEfeitoDeAcesso(c.env, sub, efeito))) {
    return c.json({ ok: true, ignored: true });
  }
  if (efeito.tipo === 'pago') {

    // F2.16: cliente que pagou por PIX passa a receber os avisos do Asaas. A
    // assinatura Pix nao debita sozinha (o Asaas emite cobranca nova a cada
    // ciclo e o cliente paga na mao), entao sem o aviso mensal ele nao paga o
    // mes 2 e a conta pausa.
    //
    // SO para Pix MANUAL, e decidido pelo metodo que NOS gravamos, nunca pelo
    // payload. Pix Automatico e cartao debitam sozinhos e nao precisam de
    // aviso; religar neles reabriria, de forma automatica, a cobranca por
    // e-mail contra o endereco que o pagador digitou. Metodo desconhecido nao
    // religa.
    if (sub.asaas_customer_id && sub.payment_method === 'pix') {
      fireAndForget(c, async () => {
        const ok = await enableCustomerNotifications(c.env, sub.asaas_customer_id!);
        if (!ok) console.error('billing_enable_notifications_failed');
      });
    }

    // F2.20/F2.21: boas-vindas com o link do painel (conectar o LinkedIn e
    // gerar a chave). Roda em todo pagamento confirmado: enviarBoasVindas
    // reivindica tenants.welcome_sent_at, entao sai uma vez so (mesmo com
    // retry ou evento em dobro) e tenta de novo no proximo evento se o envio
    // falhar. Sem e-mail configurado nada acontece: o link do painel ja ficou
    // salvo no navegador de quem pagou pela tela do checkout.
    fireAndForget(c, () => enviarBoasVindas(c.env, sub.tenant_id));
  }

  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /hooks/cakto: eventos da Cakto (segundo gateway). Fonte: so a doc
// oficial (docs.cakto.com.br/conceitos/webhooks). Traduz o evento para o MESMO
// efeito de acesso do Asaas (aplicarEfeitoDeAcesso); test/cakto.test.ts prova a
// paridade caso a caso.
//
// Autenticacao: X-Cakto-Signature (HMAC-SHA256 do "timestamp.corpo cru" com o
// secret do webhook, ate 5 min). O `secret` que tambem vem no corpo NAO basta:
// quem capturasse uma entrega o reusaria com outro corpo.
//
// A Cakto nao reenvia resposta nao-2xx (so erro de rede ou timeout de 8 s):
// evento que nao e nosso, ou que nao muda acesso, volta 200 ignorado.
// ---------------------------------------------------------------------------

const CAKTO_PAGO = new Set(['purchase_approved', 'subscription_renewed', 'subscription_late_recovered']);
const CAKTO_ATRASADO = new Set(['subscription_late', 'subscription_renewal_refused']);
// Estorno e contestacao: o dinheiro voltou ou esta em disputa. Mesma regra do
// PAYMENT_REFUNDED e do chargeback do Asaas: pausa, nunca apaga.
const CAKTO_ESTORNADO = new Set(['chargeback', 'refund']);
const CAKTO_CANCELADO = new Set(['subscription_canceled']);

function efeitoCakto(event: string, pedido: Record<string, unknown>): EfeitoDeAcesso | null {
  if (CAKTO_PAGO.has(event)) {
    return {
      tipo: 'pago',
      pagoEm: pickString(pedido, 'paidAt'),
      vencimento: pickString(pedido, 'due_date') ?? pickString(pedido, 'paidAt'),
    };
  }
  if (CAKTO_ATRASADO.has(event)) return {
    tipo: 'renovacao_pendente',
    vencimento: pickString(pedido, 'due_date') ?? pickString(pedido, 'createdAt'),
  };
  if (CAKTO_ESTORNADO.has(event)) return { tipo: 'estornado' };
  if (CAKTO_CANCELADO.has(event)) return { tipo: 'cancelado' };
  return null;
}

// O formato de data.subscription nao esta na doc (so "objeto | null"): aceita
// id texto ou numero.
function idDaAssinatura(pedido: Record<string, unknown>): string | null {
  const id = asRecord(pedido.subscription).id;
  if (typeof id === 'string' && id.length > 0) return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return null;
}

interface CaktoRow {
  last_cakto_payment_at?: string | null;
  cakto_offer_id?: string;
  billing_period?: string;
  tenant_id: string;
  cakto_subscription_id: string | null;
  status: string | null;
  access_until: string | null;
}

async function processarPedidoCakto(
  c: Ctx,
  event: string,
  pedido: Record<string, unknown>,
): Promise<boolean> {
  const efeito = efeitoCakto(event, pedido);
  // subscription_created nao muda acesso, mas revela o id da assinatura: sem
  // ele, renovacao que chegue sem callback nao acharia o tenant.
  if (!efeito && event !== 'subscription_created') return false;
  const callback = pickString(pedido, 'callback');
  const assinatura = idDaAssinatura(pedido);

  // O tenant sai SO do que nos gravamos: o callback opaco que pusemos no link
  // do checkout, ou a assinatura que o 1o pagamento revelou (renovacao pode
  // vir sem callback).
  const buscar = async (filtro: Record<string, string>) =>
    (
      await supabaseSelect<CaktoRow>(c.env, 'billing_subscriptions', {
        ...filtro,
        provider: 'eq.cakto',
        select: 'tenant_id,cakto_subscription_id,status,access_until,cakto_offer_id,billing_period,last_cakto_payment_at,grace_until',
        limit: '1',
      })
    )[0];
  let sub: CaktoRow | undefined;
  if (callback) sub = await buscar({ cakto_ref: `eq.${callback}` });
  if (!sub && callback && assinatura && event === 'purchase_approved') {
    const oferta = pickString(asRecord(pedido.offer), 'id');
    const pedidoId = pickString(pedido, 'id');
    if (oferta && pedidoId && await confirmarRetorno(c.env, callback, assinatura, oferta, pedidoId)) {
      sub = await buscar({ cakto_ref: `eq.${callback}` });
    }
  }
  if (!sub && assinatura) sub = await buscar({ cakto_subscription_id: `eq.${assinatura}` });
  if (!sub) {
    console.error('cakto_unknown_order');
    return false;
  }
  if (await entityThrottled(c, 'billing-sub', sub.tenant_id)) {
    console.error(`cakto_throttled: ${sub.tenant_id}`);
    return false;
  }
  if (assinatura && sub.cakto_subscription_id && sub.cakto_subscription_id !== assinatura) {
    console.error(`cakto_subscription_conflict: ${sub.tenant_id}`);
    return false;
  }

  const oferta = pickString(asRecord(pedido.offer), 'id');
  if (sub.cakto_offer_id && oferta !== sub.cakto_offer_id &&
      (oferta || !assinatura || assinatura !== sub.cakto_subscription_id)) {
    return false;
  }

  if (assinatura && !sub.cakto_subscription_id) {
    await supabaseUpdate(
      c.env,
      'billing_subscriptions',
      { tenant_id: `eq.${sub.tenant_id}`, cakto_subscription_id: 'is.null' },
      { cakto_subscription_id: assinatura },
    );
  }
  const pedidoId = pickString(pedido, 'id');
  if (event === 'purchase_approved' && pedidoId) {
    await supabaseUpdate(
      c.env,
      'billing_subscriptions',
      { tenant_id: `eq.${sub.tenant_id}`, cakto_order_id: 'is.null' },
      { cakto_order_id: pedidoId },
    );
  }

  if (!efeito) return true;
  const vinculo = { ...sub, billing_period: sub.billing_period ?? 'monthly' };
  if (!(await aplicarEfeitoDeAcesso(c.env, vinculo, efeito))) return true;

  if (efeito.tipo === 'pago') {
    const metodo = metodoDoPedido(pickString(pedido, 'paymentMethod'));
    if (metodo) {
      await supabaseUpdate(
        c.env,
        'billing_subscriptions',
        { tenant_id: `eq.${sub.tenant_id}` },
        { payment_method: metodo },
      );
    }
    const tenantId = sub.tenant_id;
    fireAndForget(c, () => enviarBoasVindas(c.env, tenantId));
  }
  return true;
}

eventHooks.post('/cakto', async (c) => {
  const kv = c.env.RATE_LIMIT;
  if (!kv) return c.json({ error: 'rate_limit_unavailable' }, 500);
  const secret = c.env.CAKTO_WEBHOOK_SECRET;
  if (!secret) return c.json({ error: 'hook_unavailable' }, 500);

  // Corpo CRU: a assinatura e sobre os bytes, antes do parse.
  const corpo = await c.req.text();
  const valida = await assinaturaValida(
    secret,
    c.req.header('x-cakto-timestamp'),
    c.req.header('x-cakto-signature'),
    corpo,
  );
  if (!valida) return c.json({ error: 'unauthorized' }, 401);

  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  if ((await bumpAttempts(kv, attemptKey('hook-ip', ip))) > HOOK_IP_DAILY_LIMIT) {
    console.error('cakto_throttled');
    return c.json({ ok: true, ignored: true });
  }

  let body: unknown;
  try {
    body = JSON.parse(corpo);
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const raiz = asRecord(body);
  const event = pickString(raiz, 'event');
  if (!event) return c.json({ error: 'invalid_payload' }, 400);

  // Webhook criado pela API manda `data` objeto; o V2 do painel, uma lista.
  const pedidos = (Array.isArray(raiz.data) ? raiz.data : [raiz.data]).map(asRecord);
  let algum = false;
  for (const pedido of pedidos) {
    algum = (await processarPedidoCakto(c, event, pedido)) || algum;
  }
  return algum ? c.json({ ok: true }) : c.json({ ok: true, ignored: true });
});
