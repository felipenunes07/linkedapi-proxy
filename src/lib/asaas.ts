import type { Env } from '../types';

// Cliente minimo do Asaas para o checkout proprio (F2.14).
//
// A chave (ASAAS_API_KEY) e segredo de conta financeira: mesma disciplina do
// master token da Unipile, nunca sai do servidor, nunca aparece em log nem em
// resposta. Erros viram codigo sem corpo cru (o corpo do Asaas pode carregar
// detalhe da conta); so a DESCRICAO de validacao (mensagem de campo, do tipo
// "CPF invalido") e logada, porque e o que o operador precisa para diagnosticar.

const DEFAULT_BASE = 'https://api.asaas.com/v3';

// O Asaas RECUSA requisicao sem User-Agent (erro user_agent_not_informed) e o
// fetch do Workers nao manda um por padrao. Confirmado no real em 2026-09-03.
const USER_AGENT = 'PlaybookAPI/1.0';

// Timeout curto: o checkout e sincrono e o cliente esta esperando.
const TIMEOUT_MS = 10_000;

export interface AsaasPixQrCode {
  encodedImage?: string;
  payload?: string;
  expirationDate?: string;
}

// Base configuravel para que `npm run dev` possa apontar ao sandbox. Sem o
// override, dev local bateria em PRODUCAO e criaria cobranca real.
function baseUrl(env: Env): string {
  return (env.ASAAS_BASE_URL ?? DEFAULT_BASE).replace(/\/+$/, '');
}

async function asaasFetch(
  env: Env,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const apiKey = env.ASAAS_API_KEY;
  if (!apiKey) {
    // Fail-closed: sem chave, o checkout nao existe (a rota responde 404).
    throw new Error('asaas_not_configured');
  }
  try {
    return await fetch(`${baseUrl(env)}${path}`, {
      ...init,
      headers: {
        access_token: apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': USER_AGENT,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // Nunca deixar erro de runtime carregar a URL/credencial para o log.
    throw new Error('asaas_unreachable');
  }
}

// Corpo de sucesso, sem deixar o SyntaxError do parse carregar trecho do JSON
// (que contem nome/e-mail/CPF do cliente) para o log.
async function readJson<T>(res: Response, code: string): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`${code}:parse`);
  }
}

// Tira dado pessoal de qualquer texto vindo do upstream antes do log: e-mail
// e qualquer numero com 8 digitos ou mais, mesmo com ponto, traco, barra,
// parenteses ou espaco no meio (CPF, CNPJ, telefone, cartao). Defesa em
// profundidade: nunca dependemos da promessa de que o Asaas nao ecoa o dado
// do cliente numa mensagem de validacao (auditoria 2026-12-17, B17).
function semDadoPessoal(texto: string): string {
  return texto
    .replace(/[^\s@]+@[^\s@]+/g, '[redigido]')
    .replace(/\d(?:[\d.\-\/() ]*\d){7,}/g, '[redigido]');
}

// Erro de validacao do Asaas. `code` e um identificador de maquina (seguro);
// `description` e texto livre do upstream, entao so sai higienizado e NUNCA no
// caminho de cartao (ver validationCode).
async function validationDetail(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as {
      errors?: { code?: string; description?: string }[];
    };
    const first = data.errors?.[0];
    if (!first) return 'sem detalhe';
    return semDadoPessoal(`${first.code ?? '?'}: ${first.description ?? '?'}`);
  } catch {
    return 'corpo ilegivel';
  }
}

// So o codigo de maquina. Usado no caminho PCI: em transacao de cartao nao se
// loga texto livre de terceiro, ponto.
async function validationCode(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { errors?: { code?: string }[] };
    return data.errors?.[0]?.code ?? 'sem_codigo';
  } catch {
    return 'corpo_ilegivel';
  }
}

export async function createCustomer(
  env: Env,
  input: {
    name: string;
    email: string;
    cpfCnpj: string;
    externalReference: string;
    // Checkout publico cria cliente com notificacao DESLIGADA: sem isso,
    // qualquer um informa o CPF/e-mail de um terceiro e a NOSSA conta dispara
    // cobranca por e-mail contra essa pessoa (spam com cara de golpe).
    notificationsEnabled: boolean;
  },
): Promise<string> {
  const res = await asaasFetch(env, '/customers', {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      email: input.email,
      cpfCnpj: input.cpfCnpj,
      externalReference: input.externalReference,
      notificationDisabled: !input.notificationsEnabled,
    }),
  });
  if (!res.ok) {
    console.error(`asaas_customer_rejected: ${await validationDetail(res)}`);
    throw new Error(`asaas_customer_failed:${res.status}`);
  }
  const data = await readJson<{ id?: string }>(res, 'asaas_customer_failed');
  if (!data.id) {
    throw new Error('asaas_customer_failed:no_id');
  }
  return data.id;
}

export async function createSubscription(
  env: Env,
  input: {
    customerId: string;
    value: number;
    description: string;
    externalReference: string;
  },
): Promise<string> {
  // Primeiro vencimento hoje: o cliente paga o Pix na hora e ja entra ativo.
  const today = new Date().toISOString().slice(0, 10);
  const res = await asaasFetch(env, '/subscriptions', {
    method: 'POST',
    body: JSON.stringify({
      customer: input.customerId,
      billingType: 'PIX',
      value: input.value,
      nextDueDate: today,
      cycle: 'MONTHLY',
      description: input.description,
      externalReference: input.externalReference,
    }),
  });
  if (!res.ok) {
    console.error(`asaas_subscription_rejected: ${await validationDetail(res)}`);
    throw new Error(`asaas_subscription_failed:${res.status}`);
  }
  const data = await readJson<{ id?: string }>(res, 'asaas_subscription_failed');
  if (!data.id) {
    throw new Error('asaas_subscription_failed:no_id');
  }
  return data.id;
}

// Liga as notificacoes do Asaas para um cliente que JA PAGOU (F2.16).
//
// O checkout cria o cliente com notificacao desligada de proposito (B2: senao
// qualquer um dispara cobranca por e-mail contra o CPF de um terceiro). Mas a
// assinatura Pix nao debita sozinha: o Asaas emite uma cobranca nova todo mes e
// o cliente precisa ser AVISADO para pagar. Depois do primeiro pagamento ele e
// um cliente verificado, entao ligar a notificacao deixa de ser risco e passa a
// ser necessario para a recorrencia funcionar.
export async function enableCustomerNotifications(
  env: Env,
  customerId: string,
): Promise<boolean> {
  const res = await asaasFetch(env, `/customers/${encodeURIComponent(customerId)}`, {
    method: 'POST',
    body: JSON.stringify({ notificationDisabled: false }),
  });
  return res.ok;
}

// PIX AUTOMATICO (F2.18): o pagador autoriza UMA vez pelo QR e o Asaas debita
// sozinho nos ciclos seguintes. E o unico caminho que junta as tres coisas que
// queremos: cobranca automatica, nossa marca na tela e ZERO escopo PCI (Pix
// nao e cartao).
//
// O QR devolvido carrega, num codigo so, o pagamento do primeiro mes E o
// consentimento da recorrencia.
export interface PixAutomaticResult {
  authorizationId: string;
  qr: { image: string; code: string; expires_at: string | null } | null;
}

export async function createPixAutomaticAuthorization(
  env: Env,
  input: {
    customerId: string;
    value: number;
    description: string;
    // Max 35 caracteres na API; o uuid do tenant sem hifens cabe (32).
    contractId: string;
  },
): Promise<PixAutomaticResult> {
  // A recorrencia comeca no proximo ciclo: o primeiro mes e pago pelo QR
  // imediato, entao startDate hoje cobraria duas vezes.
  const inicio = new Date();
  inicio.setMonth(inicio.getMonth() + 1);

  const res = await asaasFetch(env, '/pix/automatic/authorizations', {
    method: 'POST',
    body: JSON.stringify({
      customerId: input.customerId,
      frequency: 'MONTHLY',
      contractId: input.contractId,
      startDate: inicio.toISOString().slice(0, 10),
      value: input.value,
      description: input.description.slice(0, 35),
      paymentCreationMode: 'SUBSCRIPTION',
      // Uma falha de debito nao cancela na hora: o Asaas tenta de novo.
      retryPolicy: 'ALLOW_THREE_IN_SEVEN_DAYS',
      immediateQrCode: { originalValue: input.value, expirationSeconds: 3600 },
    }),
  });
  if (!res.ok) {
    console.error(`asaas_pix_auto_rejected: ${await validationDetail(res)}`);
    throw new Error(`asaas_pix_auto_failed:${res.status}`);
  }
  const data = await readJson<{
    id?: string;
    payload?: string;
    encodedImage?: string;
    immediateQrCode?: { expirationDate?: string };
  }>(res, 'asaas_pix_auto_failed');
  if (!data.id) {
    throw new Error('asaas_pix_auto_failed:no_id');
  }
  return {
    authorizationId: data.id,
    qr: data.payload
      ? {
          image: data.encodedImage ?? '',
          code: data.payload,
          expires_at: data.immediateQrCode?.expirationDate ?? null,
        }
      : null,
  };
}

export async function cancelPixAutomaticAuthorization(
  env: Env,
  authorizationId: string,
): Promise<boolean> {
  const res = await asaasFetch(
    env,
    `/pix/automatic/authorizations/${encodeURIComponent(authorizationId)}`,
    { method: 'DELETE' },
  );
  return res.ok;
}

// Corrige o e-mail do cliente no Asaas (F2.23). E para esse endereco que o
// Asaas manda faturas e avisos quando as notificacoes forem ligadas no 1o
// pagamento; corrigir so no nosso banco deixaria as faturas indo para quem
// recebeu o e-mail digitado errado. Log so do status: o corpo de erro pode
// ecoar o endereco.
export async function updateCustomerEmail(
  env: Env,
  customerId: string,
  email: string,
): Promise<boolean> {
  const res = await asaasFetch(env, `/customers/${encodeURIComponent(customerId)}`, {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  if (!res.ok) {
    console.error(`asaas_customer_email_rejected:${res.status}`);
  }
  return res.ok;
}

// CARTAO RECORRENTE via Checkout hospedado do Asaas (F2.25). O pagador digita o
// cartao (e os dados dele) NA PAGINA DO ASAAS: nenhum dado de cartao toca a
// nossa infra (zero escopo PCI, mesma razao do F2.18).
//
// O checkout NAO aceita cliente pre-criado (o campo `customer` e recusado mesmo
// com id existente; confirmado no real em 2026-09-10) e o `customerData` exige
// telefone e endereco completo. Entao o Asaas cria o cliente, e a ANCORA do
// cartao no /hooks/billing e o id desta sessao (payment.checkoutSession e
// CHECKOUT_PAID), que nos gravamos em billing_subscriptions.asaas_checkout_id.
export interface CardCheckoutResult {
  checkoutId: string;
  url: string;
}

// Data/hora de Sao Paulo (UTC-3, sem horario de verao desde 2019) no formato
// que o Asaas usa em `subscription.nextDueDate`: primeira cobranca = hoje.
function agoraSaoPaulo(): string {
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

export async function createCardCheckout(
  env: Env,
  input: {
    value: number;
    description: string;
    externalReference: string;
    successUrl: string;
    cancelUrl: string;
    expiredUrl: string;
  },
): Promise<CardCheckoutResult> {
  const res = await asaasFetch(env, '/checkouts', {
    method: 'POST',
    body: JSON.stringify({
      billingTypes: ['CREDIT_CARD'],
      chargeTypes: ['RECURRENT'],
      minutesToExpire: 60,
      externalReference: input.externalReference,
      callback: {
        successUrl: input.successUrl,
        cancelUrl: input.cancelUrl,
        expiredUrl: input.expiredUrl,
      },
      items: [
        {
          name: 'Playbook API',
          description: input.description,
          quantity: 1,
          value: input.value,
        },
      ],
      subscription: {
        cycle: 'MONTHLY',
        nextDueDate: agoraSaoPaulo(),
      },
    }),
  });
  if (!res.ok) {
    console.error(`asaas_card_checkout_rejected: ${await validationDetail(res)}`);
    throw new Error(`asaas_card_checkout_failed:${res.status}`);
  }
  const data = await readJson<{ id?: string; link?: string }>(
    res,
    'asaas_card_checkout_failed',
  );
  if (!data.id) {
    throw new Error('asaas_card_checkout_failed:no_id');
  }
  // Usa o `link` da resposta (formato real: www.asaas.com/checkoutSession/show/
  // <id>), mas SO se for do dominio do Asaas: o navegador do cliente vai para
  // la. Sem link valido, monta pelo id. Sandbox e producao tem hosts diferentes.
  const host = baseUrl(env).includes('sandbox')
    ? 'https://sandbox.asaas.com'
    : 'https://www.asaas.com';
  const url =
    typeof data.link === 'string' && LINK_ASAAS.test(data.link)
      ? data.link
      : `${host}/checkoutSession/show/${encodeURIComponent(data.id)}`;
  return { checkoutId: data.id, url };
}

const LINK_ASAAS = /^https:\/\/(www\.|sandbox\.)?asaas\.com\//;

// Resultado do cancelamento de uma sessao (review F2.27):
//   'ok'       cancelada agora;
//   'recusado' 4xx definitivo: a sessao ja venceu, foi cancelada ou foi paga;
//   'falhou'   sem resposta, 5xx ou 429: a sessao PODE seguir viva e pagavel.
// So 'falhou' e "nao sei". Nunca lanca.
export type ResultadoCancelamento = 'ok' | 'recusado' | 'falhou';

export async function cancelCardCheckout(
  env: Env,
  checkoutId: string,
): Promise<ResultadoCancelamento> {
  let res: Response;
  try {
    res = await asaasFetch(env, `/checkouts/${encodeURIComponent(checkoutId)}/cancel`, {
      method: 'POST',
    });
  } catch {
    return 'falhou';
  }
  if (res.ok) return 'ok';
  if (res.status === 429 || res.status >= 500) return 'falhou';
  return 'recusado';
}

// ---------------------------------------------------------------------------
// Consultas de cobranca (review F2.25, 2a rodada). SO endpoints documentados:
//   GET /v3/payments/{id}  (objeto traz checkoutSession, subscription, customer)
//   GET /v3/payments?checkoutSession=|subscription=|customer=|status=
// Sao a fonte da verdade no servidor: o webhook nao precisa confiar no payload
// para ligar uma cobranca de cartao ao tenant, e a faxina/reuso sabem se uma
// sessao ou autorizacao ja teve pagamento. Falha de consulta = null ("nao
// sei"), e quem chama nunca arrisca nada com null.
// ---------------------------------------------------------------------------

export interface CobrancaResumo {
  id: string;
  status: string;
  subscription: string | null;
  customer: string | null;
  checkoutSession: string | null;
  // Vencimento 'YYYY-MM-DD': ordena as cobrancas da mesma assinatura.
  dueDate: string | null;
}

function texto(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function resumir(p: Record<string, unknown>): CobrancaResumo | null {
  const id = texto(p.id);
  const status = texto(p.status);
  if (!id || !status) return null;
  return {
    id,
    status,
    subscription: texto(p.subscription),
    customer: texto(p.customer),
    checkoutSession: texto(p.checkoutSession),
    dueDate: texto(p.dueDate),
  };
}

export async function getPayment(env: Env, paymentId: string): Promise<CobrancaResumo | null> {
  const res = await asaasFetch(env, `/payments/${encodeURIComponent(paymentId)}`);
  if (!res.ok) return null;
  const data = await readJson<Record<string, unknown>>(res, 'asaas_payment_failed');
  return resumir(data);
}

export async function listPayments(
  env: Env,
  filtro: { checkoutSession?: string; subscription?: string; customer?: string; status?: string },
  limit = 10,
): Promise<CobrancaResumo[] | null> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(filtro)) {
    if (v) qs.set(k, v);
  }
  if ([...qs.keys()].filter((k) => k !== 'status').length === 0) {
    // Sem filtro de dono listaria a conta inteira: nunca.
    return null;
  }
  qs.set('limit', String(limit));
  const res = await asaasFetch(env, `/payments?${qs.toString()}`);
  if (!res.ok) return null;
  const data = await readJson<{ data?: Record<string, unknown>[] }>(res, 'asaas_payments_failed');
  if (!Array.isArray(data.data)) return null;
  // A conta Asaas e compartilhada com outras vendas da empresa: um filtro que o
  // Asaas ignorasse devolveria cobrancas de OUTROS clientes. Cada item precisa
  // casar com todos os filtros pedidos; um que nao casa (ou vem sem o campo)
  // invalida a resposta inteira. Resultado: "nao sei", nunca dado alheio.
  const lista = data.data.map(resumir);
  const casa = (p: CobrancaResumo | null): p is CobrancaResumo =>
    p !== null &&
    (!filtro.checkoutSession || p.checkoutSession === filtro.checkoutSession) &&
    (!filtro.subscription || p.subscription === filtro.subscription) &&
    (!filtro.customer || p.customer === filtro.customer) &&
    (!filtro.status || p.status === filtro.status);
  return lista.every(casa) ? (lista as CobrancaResumo[]) : null;
}

// Cobranca QUITADA: dinheiro efetivamente recebido ou confirmado. Usado para
// descartar um PAYMENT_OVERDUE velho. Negativacao pedida (DUNNING_REQUESTED),
// cartao em analise de risco, estorno e chargeback NAO provam pagamento e
// ficam de fora de proposito: neles o atraso tem que valer (review F2.27).
export const STATUS_QUITADOS = new Set([
  'CONFIRMED',
  'RECEIVED',
  'RECEIVED_IN_CASH',
  'DUNNING_RECEIVED',
]);

// Contestacao do cartao ainda aberta: enquanto durar, pagamento novo da mesma
// assinatura nao despausa (senao "cobra, contesta, reativa" todo mes).
export const STATUS_CONTESTADOS = new Set([
  'CHARGEBACK_REQUESTED',
  'CHARGEBACK_DISPUTE',
  'AWAITING_CHARGEBACK_REVERSAL',
]);

// Status de uma autorizacao de Pix Automatico. null se o Asaas nao respondeu.
export async function pixAutomaticAuthorizationStatus(
  env: Env,
  authorizationId: string,
): Promise<string | null> {
  const res = await asaasFetch(
    env,
    `/pix/automatic/authorizations/${encodeURIComponent(authorizationId)}`,
  );
  if (!res.ok) return null;
  const data = await readJson<{ status?: string }>(res, 'asaas_pix_auto_status_failed');
  return typeof data.status === 'string' ? data.status : null;
}

// CARTAO no NOSSO formulario continua proibido (F2.18): o Asaas nao oferece
// tokenizacao no navegador e exige SAQ-D de quem digita cartao em pagina
// propria. Por isso o cartao vai pelo checkout hospedado acima.

// Desfaz a assinatura quando o vinculo no nosso banco falha: sem isso o cliente
// seria cobrado por uma assinatura que o webhook nunca conseguiria resolver.
export async function cancelSubscription(
  env: Env,
  subscriptionId: string,
): Promise<boolean> {
  const res = await asaasFetch(
    env,
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    { method: 'DELETE' },
  );
  return res.ok;
}

// Dados da assinatura para a tela de assinatura do cliente (F2.37). So o que
// a tela mostra: quando cai a proxima e como ele paga. Nada de ids nem de
// detalhe da nossa conta no gateway.
export async function getSubscription(
  env: Env,
  subscriptionId: string,
): Promise<{ nextDueDate: string | null; billingType: string | null; status: string | null } | null> {
  let res: Response;
  try {
    res = await asaasFetch(env, `/subscriptions/${encodeURIComponent(subscriptionId)}`);
  } catch {
    return null;
  }
  if (!res.ok) {
    return null;
  }
  const data = await readJson<{
    nextDueDate?: string;
    billingType?: string;
    status?: string;
  }>(res, 'asaas_subscription_get_failed').catch(() => null);
  if (!data) return null;
  return {
    nextDueDate: typeof data.nextDueDate === 'string' ? data.nextDueDate : null,
    billingType: typeof data.billingType === 'string' ? data.billingType : null,
    status: typeof data.status === 'string' ? data.status : null,
  };
}

// Primeira cobranca da assinatura (a que o cliente paga agora).
export async function firstPaymentId(
  env: Env,
  subscriptionId: string,
): Promise<string | null> {
  const res = await asaasFetch(
    env,
    `/subscriptions/${encodeURIComponent(subscriptionId)}/payments?limit=1`,
  );
  if (!res.ok) {
    return null;
  }
  const data = await readJson<{ data?: { id?: string }[] }>(
    res,
    'asaas_payments_failed',
  );
  return data.data?.[0]?.id ?? null;
}

export async function pixQrCode(
  env: Env,
  paymentId: string,
): Promise<AsaasPixQrCode | null> {
  const res = await asaasFetch(
    env,
    `/payments/${encodeURIComponent(paymentId)}/pixQrCode`,
  );
  if (!res.ok) {
    return null;
  }
  return await readJson<AsaasPixQrCode>(res, 'asaas_pix_failed');
}
