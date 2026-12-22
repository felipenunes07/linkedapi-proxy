import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, Variables } from '../types';
import { supabaseSelect, supabaseUpdate } from '../lib/supabase';
import { hashApiKey } from '../lib/hash';
import { attemptKey, bumpAttempts, bumpVolume } from '../lib/throttle';
import { fireAndForget } from '../lib/async';
import { emailValido } from '../lib/documento';
import { emailConfigured } from '../lib/email';
import { updateCustomerEmail } from '../lib/asaas';
import { provedorDoVinculo } from '../lib/pagamentos';
import * as cakto from '../lib/cakto';
import { ofertaParaRetorno, iniciarRetorno } from '../lib/retornoCakto';
import { isValidWebhookUrl } from './selfservice';
import {
  createWebhook,
  deleteLegacy,
  deleteWebhook,
  getLegacyUrl,
  isWebhookId,
  listWebhooks,
  MAX_WEBHOOKS_PER_TENANT,
  parseEvents,
  parseName,
  putLegacy,
  WEBHOOK_EVENTS,
} from '../lib/clientWebhooks';
import { accountIdPublico } from '../lib/contas';
import {
  chaveVencida,
  createKey,
  DEFAULT_KEY_NAME,
  emitirChave,
  isKeyId,
  listKeys,
  MAX_ACTIVE_KEYS,
  parseExpiry,
  parseKeyName,
  revokeKey,
} from '../lib/chaves';
import { aplicarEfeitoDeAcesso, assinaturaValendo, CAKTO_PAYMENT_PORTAL } from '../lib/billing';
import {
  resolvePortalToken,
  exchangeLinkToken,
  createConnectLink,
  createPortalToken,
  createSeatToken,
  enviarLinkDeAcesso,
  seatRef,
  seatsInUse,
  tenantsDoGrupo,
  LOGIN_LINK_TTL_MS,
  type PortalSession,
} from '../lib/portal';
import {
  avisarSenhaAlterada,
  conferirSenha,
  emailDoDono,
  entrarComSenha,
  gravarSenha,
  senhaAceitavel,
  versaoDaSenha,
  SENHA_MAX,
} from '../lib/senha';

// Painel do cliente (F2.20/F2.21): o que o dashboard de uma API self-service
// faz. O cliente paga no checkout e, sem operador no meio, conecta o LinkedIn
// e gera a propria chave de API.
//
//   GET  /portal/status   assinatura, LinkedIn, chave e uso de hoje
//   POST /portal/connect  link do wizard para conectar (ou reconectar) o LinkedIn
//   GET  /portal/keys     lista as chaves da conta (nome, validade, ultimo uso)
//   POST /portal/keys     cria uma chave nomeada (mostrada UMA vez), sem mexer nas outras
//   DELETE /portal/keys/:id  revoga UMA chave
//   POST /portal/key      (legado) gera a chave e revoga as anteriores
//   PUT  /portal/email    corrige o e-mail de contato (so antes do 1o pagamento)
//   POST /portal/logout   revoga a sessao usada, ou todas ({ "all": true })
//   POST /portal/session  troca um link do e-mail (uso unico) por uma sessao
//   POST /portal/login    manda por e-mail um link novo de acesso
//   POST /portal/password-login  entra com e-mail e senha (F2.48)
//   GET  /portal/password  diz se ha senha e se a troca pede a atual
//   PUT  /portal/password  cria ou troca a senha do painel
//
// Autenticacao: header X-PORTAL-TOKEN com a SESSAO (lk_portal_). O token
// decide o tenant; NENHUM id vem do request (mesma regra do account_id no
// proxy). CORS restrito a landing (src/index.ts); o header proprio forca
// preflight em chamada cross-site.
//
// Camadas (fail-closed, na ordem): KV obrigatorio -> teto por IP -> teto de
// tokens invalidos por IP (antes de tocar o banco) -> token -> regra de
// negocio -> teto por tenant nas acoes que custam (link, chave).

type Ctx = Context<{ Bindings: Env; Variables: Variables }>;

// /status faz polling enquanto espera o Pix (10s, com teto de tempo) e um IP
// de operadora movel (CGNAT) pode ser dividido por varios clientes: folgado de
// proposito. A defesa contra enumeracao e o teto de tokens INEXISTENTES abaixo.
const MAX_REQUESTS_PER_IP = 2000;
const MAX_BAD_TOKENS_PER_IP = 30;
const MAX_CONNECT_LINKS_PER_TENANT = 10;
const MAX_KEYS_PER_TENANT = 5;
const MAX_KEY_CREATIONS_PER_TENANT = 30;
const MAX_LOGIN_PER_IP = 10;
const MAX_LOGIN_PER_EMAIL = 3;
const MAX_PASSWORD_LOGIN_PER_IP = 30;
const MAX_PASSWORD_LOGIN_PER_EMAIL_AND_IP = 10;
const MAX_PASSWORD_CHANGES_PER_TENANT = 10;
const MAX_SESSION_PER_IP = 30;
const MAX_TOKEN_LENGTH = 200;
const MAX_EMAIL = 150;
const DEFAULT_SEAT_CAP = 10;
const KEY_LOCK_TTL_SECONDS = 60;
const MAX_WEBHOOK_CHANGES_PER_TENANT = 20;
const MAX_SEAT_TOKENS_PER_TENANT = 10;
const MAX_CANCEL_PER_TENANT = 10;
// Mesmo default do checkout: o painel mostra o que a venda cobra.
const DEFAULT_PRICE_BRL = 67;
const MAX_SEATS_READS_PER_TENANT = 600;
const MAX_SWITCH_PER_TENANT = 60;
// O token de assento so precisa viver da decisao ate o checkout terminar.
const SEAT_TOKEN_TTL_MS = 30 * 60 * 1000;
const LINK_TOKEN_FORMAT = /^lk_plink_[0-9a-f]{64}$/;
const SEAT_REF_FORMAT = /^[0-9a-f]{24}$/;

interface AccountRow {
  unipile_account_id: string;
  status: string;
}

interface BillingRow {
  status: string;
}

interface UsageRow {
  action: string;
  count: number;
}

type LinkedinState =
  | { state: 'none' | 'active' | 'paused' }
  | { state: 'disconnected'; accountId: string };

// Estado do LinkedIn do tenant a partir das linhas (mais recente primeiro).
// 1 assento = 1 conta: ativa vence; pausa (billing) vem antes de desconexao.
// Separado do accountId de proposito: a lista de assentos (F2.29) precisa do
// estado sem NUNCA carregar o id da origem nas linhas que consulta.
function estadoDasContas(rows: { status: string }[]): LinkedinState['state'] {
  if (rows.some((r) => r.status === 'active')) return 'active';
  if (rows.some((r) => r.status === 'paused')) return 'paused';
  if (rows.some((r) => r.status === 'disconnected')) return 'disconnected';
  return 'none';
}

function linkedinState(rows: AccountRow[]): LinkedinState {
  const state = estadoDasContas(rows);
  if (state !== 'disconnected') return { state };
  const recente = rows.find((r) => r.status === 'disconnected')!;
  return { state, accountId: recente.unipile_account_id };
}

async function subscriptionStatus(env: Env, tenantId: string): Promise<string> {
  const rows = await supabaseSelect<BillingRow>(env, 'billing_subscriptions', {
    tenant_id: `eq.${tenantId}`,
    select: 'status',
    limit: '1',
  });
  return rows[0]?.status ?? 'none';
}

// Reconectar o LinkedIn e gerar a chave valem enquanto a assinatura da
// direito de uso, inclusive cancelada dentro do periodo pago.
async function assinaturaDaDireito(env: Env, tenantId: string): Promise<boolean> {
  const rows = await supabaseSelect<{ status: string; access_until?: string | null }>(
    env,
    'billing_subscriptions',
    { tenant_id: `eq.${tenantId}`, select: 'status,access_until,grace_until', limit: '1' },
  );
  return assinaturaValendo(rows[0]);
}

function tenantAccounts(env: Env, tenantId: string): Promise<AccountRow[]> {
  return supabaseSelect<AccountRow>(env, 'connected_accounts', {
    tenant_id: `eq.${tenantId}`,
    provider: 'eq.linkedin',
    select: 'unipile_account_id,status',
    order: 'created_at.desc',
  });
}

function jsonExigido(c: Ctx): Response | null {
  const contentType = (c.req.header('content-type') ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return c.json({ error: 'invalid_content_type' }, 415);
  }
  return null;
}

async function lerCorpo(c: Ctx): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return (body ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function gate(c: Ctx): Promise<PortalSession | Response> {
  const kv = c.env.RATE_LIMIT;
  if (!kv) {
    return c.json({ error: 'rate_limit_unavailable' }, 500);
  }
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  if ((await bumpVolume(kv, attemptKey('portal-ip', ip))) > MAX_REQUESTS_PER_IP) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const token = c.req.header('X-PORTAL-TOKEN');
  if (!token) {
    return c.json({ error: 'missing_portal_token' }, 401);
  }

  // Quem ja errou demais hoje nem chega ao banco (enumeracao de token).
  const badKey = attemptKey('portal-bad-ip', ip);
  if (Number((await kv.get(badKey)) ?? '0') >= MAX_BAD_TOKENS_PER_IP) {
    return c.json({ error: 'rate_limited' }, 429);
  }
  const check =
    token.length <= MAX_TOKEN_LENGTH
      ? await resolvePortalToken(c.env, token)
      : ({ motivo: 'inexistente' } as const);
  if ('motivo' in check) {
    // So token que NUNCA existiu conta como tentativa ruim (enumeracao).
    // Sessao vencida ou revogada e cliente legitimo com dado velho, e punir
    // isso bloqueava o proprio IP dele (review F2.21, 2a passada).
    if (check.motivo === 'inexistente') await bumpAttempts(kv, badKey);
    return c.json({ error: 'invalid_portal_token' }, 401);
  }

  // Toda resposta autenticada do painel e dado da conta: nunca cachear.
  c.header('Cache-Control', 'no-store');
  return check.session;
}

export const portal = new Hono<{ Bindings: Env; Variables: Variables }>();

portal.get('/status', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  const hoje = new Date().toISOString().slice(0, 10);
  const [linhaAssinatura, contas, chaves, uso] = await Promise.all([
    supabaseSelect<{ status: string; access_until?: string | null }>(
      c.env,
      'billing_subscriptions',
      { tenant_id: `eq.${s.tenantId}`, select: 'status,access_until,grace_until', limit: '1' },
    ).then((r) => r[0]),
    tenantAccounts(c.env, s.tenantId),
    supabaseSelect<{ expires_at?: string | null }>(c.env, 'api_keys', {
      tenant_id: `eq.${s.tenantId}`,
      status: 'eq.active',
      select: 'expires_at',
    }),
    supabaseSelect<UsageRow>(c.env, 'usage_daily', {
      tenant_id: `eq.${s.tenantId}`,
      day: `eq.${hoje}`,
      select: 'action,count',
    }),
  ]);
  const usado = (acao: string) => uso.find((u) => u.action === acao)?.count ?? 0;

  // Whitelist: nada de tenant_id, account_id nem ids de cobranca. O e-mail e
  // o do PROPRIO dono da sessao (para ele conferir para onde vao os avisos).
  return c.json({
    ok: true,
    data: {
      name: s.tenantName,
      email: s.contactEmail,
      subscription: linhaAssinatura?.status ?? 'none',
      // Direito de uso agora: em dia, ou cancelada dentro do periodo pago
      // (auditoria 2026-12-17). O painel usa isto para liberar a reconexao e
      // a chave, e a data para dizer ate quando a conta funciona.
      paid_access: assinaturaValendo(linhaAssinatura),
      access_until:
        linhaAssinatura?.status === 'canceled' ? (linhaAssinatura.access_until ?? null) : null,
      linkedin: linkedinState(contas).state,
      // Chave que autentica agora: ativa e dentro da validade (F2.47).
      has_key: chaves.some((k) => !chaveVencida(k.expires_at)),
      limits: s.limits,
      // Uma chave por acao com limite (F2.41): o painel le messages e
      // invitations; as demais vem junto para quem quiser mostrar.
      usage_today: Object.fromEntries(
        Object.keys(s.limits).map((acao) => [acao, usado(acao)]),
      ),
      docs_url: `${new URL(c.req.url).origin}/docs`,
      email_login: emailConfigured(c.env),
    },
  });
});

portal.post('/connect', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  if (!(await assinaturaDaDireito(c.env, s.tenantId))) {
    return c.json({ error: 'payment_required' }, 402);
  }
  const linkedin = linkedinState(await tenantAccounts(c.env, s.tenantId));
  if (linkedin.state === 'active') {
    return c.json({ error: 'already_connected' }, 409);
  }
  if (linkedin.state === 'paused') {
    return c.json({ error: 'payment_required' }, 402);
  }

  const tentativas = await bumpAttempts(
    c.env.RATE_LIMIT,
    attemptKey('portal-connect', s.tenantId),
  );
  if (tentativas > MAX_CONNECT_LINKS_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  // Conta nova ocupa seat da conta-mestra. O proprio tenant (assinatura
  // ativa) ja entra na contagem, entao so estoura se PASSAR do teto.
  async function seatDisponivel(): Promise<boolean> {
    const seatCap = Number(c.env.SEAT_CAP ?? DEFAULT_SEAT_CAP);
    return !Number.isFinite(seatCap) || (await seatsInUse(c.env)) <= seatCap;
  }

  if (linkedin.state === 'none' && !(await seatDisponivel())) {
    console.error('portal_connect_sold_out');
    return c.json({ error: 'sold_out' }, 503);
  }

  let link =
    linkedin.state === 'disconnected'
      ? await createConnectLink(c.env, s.tenantId, 'reconnect', linkedin.accountId, {
          voltarAoPainel: true,
        })
      : await createConnectLink(c.env, s.tenantId, 'create', undefined, {
          voltarAoPainel: true,
        });

  // Reconexao so existe enquanto a conta existe na origem. Se ela foi apagada
  // la (F2.40), o link de reconexao falha e o cliente ficaria preso num
  // 503 sem saida, pagando. Cai para uma conexao nova, que resolve sozinho.
  if (!link && linkedin.state === 'disconnected') {
    if (!(await seatDisponivel())) {
      console.error('portal_connect_sold_out');
      return c.json({ error: 'sold_out' }, 503);
    }
    console.error('portal_connect_reconexao_impossivel');
    link = await createConnectLink(c.env, s.tenantId, 'create', undefined, {
      voltarAoPainel: true,
    });
  }
  if (!link) {
    console.error('portal_connect_link_failed');
    return c.json({ error: 'connect_unavailable' }, 503);
  }
  return c.json({
    ok: true,
    data: {
      url: link.url,
      expires_at: link.expiresAt,
      reconnect: linkedin.state === 'disconnected',
    },
  });
});

portal.post('/key', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  if (!(await assinaturaDaDireito(c.env, s.tenantId))) {
    return c.json({ error: 'payment_required' }, 402);
  }
  // Chave sem conta conectada nao autentica (resolveTenant exige a conta):
  // entregar uma agora so geraria 401 e ticket de suporte.
  const linkedin = linkedinState(await tenantAccounts(c.env, s.tenantId));
  if (linkedin.state !== 'active') {
    return c.json({ error: 'linkedin_not_connected' }, 409);
  }

  const kv = c.env.RATE_LIMIT;
  // Duas abas (ou retry) gerando ao mesmo tempo revogariam a chave uma da
  // outra e o tenant ficaria sem nenhuma (review M2).
  const lockKey = `portal:key:lock:${s.tenantId}`;
  if (await kv.get(lockKey)) {
    return c.json({ error: 'key_in_progress' }, 409);
  }
  const tentativas = await bumpAttempts(kv, attemptKey('portal-key', s.tenantId));
  if (tentativas > MAX_KEYS_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }
  await kv.put(lockKey, '1', { expirationTtl: KEY_LOCK_TTL_SECONDS });

  try {
    // Ordem igual a da rotacao: cria a nova ANTES de revogar as antigas, para
    // o tenant nunca ficar sem chave se algo falhar no meio.
    const { apiKey, key } = await emitirChave(c.env, s.tenantId, {
      name: DEFAULT_KEY_NAME,
      expiresAt: null,
    });
    // Revoga as ANTERIORES a esta pela data de criacao (F2.23): o lock KV
    // acima nao e exclusao mutua, e com "diferente desta" duas geracoes
    // simultaneas revogariam uma a outra e o tenant ficaria sem chave. Pela
    // data, a mais nova sempre sobrevive.
    const criadaEm = key.created_at;
    await supabaseUpdate(
      c.env,
      'api_keys',
      criadaEm
        ? {
            tenant_id: `eq.${s.tenantId}`,
            status: 'eq.active',
            created_at: `lt.${criadaEm}`,
          }
        : {
            tenant_id: `eq.${s.tenantId}`,
            status: 'eq.active',
            id: `neq.${key.id}`,
          },
      { status: 'revoked', revoked_at: new Date().toISOString() },
    );

    return c.json({
      ok: true,
      data: {
        api_key: apiKey,
        note: 'Guarde agora: este valor não será exibido de novo. Chaves anteriores desta conta foram revogadas.',
      },
    });
  } finally {
    await kv.delete(lockKey).catch(() => {});
  }
});

// Varias chaves por conta (F2.47): cada uma com nome, validade opcional e
// revogacao propria. Mesmas barreiras da geracao de antes (assinatura com
// direito + LinkedIn conectado, teto diario por conta); criar NAO revoga
// nenhuma outra, entao nao precisa da trava de concorrencia do /portal/key.
portal.get('/keys', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const keys = await listKeys(c.env, s.tenantId);
  return c.json({ ok: true, data: { keys, max: MAX_ACTIVE_KEYS } });
});

portal.post('/keys', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const body = await lerCorpo(c);
  const name = parseKeyName(body?.name);
  if (!name) return c.json({ error: 'invalid_name' }, 400);
  const expiresAt = parseExpiry(body?.expires_at);
  if (expiresAt === undefined) return c.json({ error: 'invalid_expires_at' }, 400);

  if (!(await assinaturaDaDireito(c.env, s.tenantId))) {
    return c.json({ error: 'payment_required' }, 402);
  }
  // Chave sem conta conectada nao autentica: entregar uma agora so geraria
  // 409 na primeira chamada e ticket de suporte.
  const linkedin = linkedinState(await tenantAccounts(c.env, s.tenantId));
  if (linkedin.state !== 'active') {
    return c.json({ error: 'linkedin_not_connected' }, 409);
  }
  const tentativas = await bumpAttempts(c.env.RATE_LIMIT, attemptKey('portal-keys', s.tenantId));
  if (tentativas > MAX_KEY_CREATIONS_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const criada = await createKey(c.env, s.tenantId, { name, expiresAt });
  if (criada === 'limit') {
    return c.json({ error: 'key_limit', max: MAX_ACTIVE_KEYS }, 409);
  }
  return c.json({
    ok: true,
    data: {
      ...criada.key,
      api_key: criada.apiKey,
      note: 'Guarde agora: este valor não será exibido de novo.',
    },
  });
});

// Revogar nao pede assinatura em dia: cortar o acesso de uma chave vazada
// tem que funcionar sempre. Chave de outra conta = 404, igual a inexistente.
portal.delete('/keys/:id', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const id = c.req.param('id');
  if (!isKeyId(id) || !(await revokeKey(c.env, s.tenantId, id))) {
    return c.json({ error: 'key_not_found' }, 404);
  }
  return c.json({ ok: true, data: { id, revoked: true } });
});

// Webhooks do cliente pelo painel, por evento (F2.43), como no dashboard da
// Unipile: a conta tem uma lista de webhooks, cada um com nome, eventos e URL.
// Mesma validacao anti-SSRF do /v1/webhook (so https:443, sem IP literal nem
// nome interno); o secret de cada webhook aparece UMA vez, na criacao.
//
//   GET    /portal/webhooks      lista (nunca o secret)
//   POST   /portal/webhooks      cria { name, url, events[] }
//   DELETE /portal/webhooks/:id  remove um webhook desta conta
portal.get('/webhooks', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const webhooks = await listWebhooks(c.env, s.tenantId);
  return c.json({
    ok: true,
    data: { webhooks, events: WEBHOOK_EVENTS, max: MAX_WEBHOOKS_PER_TENANT },
  });
});

portal.post('/webhooks', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const body = await lerCorpo(c);
  const name = parseName(body?.name);
  if (!name) return c.json({ error: 'invalid_name' }, 400);
  const events = parseEvents(body?.events);
  if (!events) return c.json({ error: 'invalid_events' }, 400);
  const url = body?.url;
  if (typeof url !== 'string' || !isValidWebhookUrl(url)) {
    return c.json({ error: 'invalid_url' }, 400);
  }
  const trocas = await bumpAttempts(c.env.RATE_LIMIT, attemptKey('portal-webhook', s.tenantId));
  if (trocas > MAX_WEBHOOK_CHANGES_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }
  const criado = await createWebhook(c.env, s.tenantId, { name, url, events });
  if (criado === 'limit') {
    return c.json({ error: 'webhook_limit' }, 409);
  }
  return c.json({
    ok: true,
    data: {
      ...criado.webhook,
      secret: criado.secret,
      note: 'Guarde o secret agora: ele assina cada evento (X-Webhook-Signature) e não será exibido de novo.',
    },
  });
});

portal.delete('/webhooks/:id', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const id = c.req.param('id');
  if (!isWebhookId(id) || !(await deleteWebhook(c.env, s.tenantId, id))) {
    return c.json({ error: 'webhook_not_found' }, 404);
  }
  return c.json({ ok: true, data: { id } });
});

// Caminho de antes (F2.26), de UM endpoint: segue valendo para o painel que
// ainda estiver aberto num navegador, e opera no webhook principal.
portal.get('/webhook', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const url = await getLegacyUrl(c.env, s.tenantId);
  return c.json({ ok: true, data: { url, configured: url !== null } });
});

portal.put('/webhook', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const body = await lerCorpo(c);
  const url = body?.url;
  if (typeof url !== 'string' || !isValidWebhookUrl(url)) {
    return c.json({ error: 'invalid_url' }, 400);
  }
  const trocas = await bumpAttempts(c.env.RATE_LIMIT, attemptKey('portal-webhook', s.tenantId));
  if (trocas > MAX_WEBHOOK_CHANGES_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }
  const secret = await putLegacy(c.env, s.tenantId, url);
  return c.json({
    ok: true,
    data: {
      url,
      secret,
      note: 'Guarde o secret agora: ele assina cada evento (X-Webhook-Signature) e não será exibido de novo.',
    },
  });
});

portal.delete('/webhook', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  await deleteLegacy(c.env, s.tenantId);
  return c.json({ ok: true, data: { configured: false } });
});

// Correcao do e-mail de contato (review I2): um erro de digitacao no checkout
// mandaria as boas-vindas (e o acesso) para um terceiro. So ANTES do primeiro
// pagamento: depois dele, o e-mail vira canal de acesso e trocar pede o
// operador (senao uma sessao vazada viraria acesso permanente). Conta extra nao
// troca nem antes: ela abre o painel do grupo e nasce com o e-mail do dono (F2.49).
portal.put('/email', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  if (s.groupId !== s.tenantId) {
    return c.json({ error: 'email_locked' }, 409);
  }

  const body = await lerCorpo(c);
  const email = body?.email;
  if (typeof email !== 'string' || email.length > MAX_EMAIL || !emailValido(email.trim())) {
    return c.json({ error: 'invalid_email' }, 400);
  }
  const subs = await supabaseSelect<BillingRow & { asaas_customer_id?: string | null }>(
    c.env,
    'billing_subscriptions',
    { tenant_id: `eq.${s.tenantId}`, select: 'status,asaas_customer_id', limit: '1' },
  );
  const sub = subs[0];
  if (!sub || sub.status !== 'pending') {
    return c.json({ error: 'email_locked' }, 409);
  }
  const normalizado = email.trim().toLowerCase();
  // O Asaas tambem precisa do e-mail certo: e para la que vao as faturas quando
  // as notificacoes forem ligadas no 1o pagamento (F2.23). Se o Asaas falhar,
  // nada muda aqui (senao os dois lados ficariam divergentes).
  if (sub.asaas_customer_id && c.env.ASAAS_API_KEY) {
    const ok = await updateCustomerEmail(c.env, sub.asaas_customer_id, normalizado).catch(
      () => false,
    );
    if (!ok) {
      console.error('portal_email_asaas_failed');
      return c.json({ error: 'billing_unavailable' }, 502);
    }
  }
  await supabaseUpdate(
    c.env,
    'tenants',
    { id: `eq.${s.tenantId}`, status: 'eq.active' },
    { contact_email: normalizado },
  );
  return c.json({ ok: true, data: { email: normalizado } });
});

// ---------------------------------------------------------------------------
// Assentos (F2.29). 1 assento = 1 tenant (assinatura, conta e chave proprias);
// o grupo so liga os assentos do MESMO cliente para o painel listar e alternar.
//
//   GET  /portal/seats   contas do grupo, com status de cada uma
//   POST /portal/seat    token de uso unico que autoriza um assento a mais
//   POST /portal/switch  troca a sessao para outro assento do mesmo grupo
// ---------------------------------------------------------------------------

interface SeatAccountRow {
  tenant_id: string;
  status: string;
  label: string | null;
  created_at: string;
}

interface SeatBillingRow {
  tenant_id: string;
  status: string;
}

// Lista as contas do grupo. Nenhum tenant_id sai daqui: cada assento e
// nomeado pela `ref` (hash truncado), que so serve para o /switch do proprio
// grupo. Rotulo: o nome do perfil que a origem confirmou na conexao; sem ele
// (ainda nao conectou), a posicao na lista.
portal.get('/seats', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  // Custa ~4 consultas, contra 1 do /status (que e a rota de polling): teto
  // proprio por tenant, para uma aba presa em recarga nao virar carga (review
  // F2.31). Folgado o bastante para o uso normal do painel.
  const tentativas = await bumpVolume(
    c.env.RATE_LIMIT,
    attemptKey('portal-seats', s.tenantId),
  );
  if (tentativas > MAX_SEATS_READS_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const tenants = await tenantsDoGrupo(c.env, s.tenantId);
  if (tenants.length === 0) {
    return c.json({ error: 'invalid_portal_token' }, 401);
  }
  const ids = tenants.map((t) => t.id);
  const [contas, assinaturas] = await Promise.all([
    supabaseSelect<SeatAccountRow>(c.env, 'connected_accounts', {
      tenant_id: `in.(${ids.join(',')})`,
      provider: 'eq.linkedin',
      select: 'tenant_id,status,label,created_at',
      order: 'created_at.desc',
    }),
    supabaseSelect<SeatBillingRow>(c.env, 'billing_subscriptions', {
      tenant_id: `in.(${ids.join(',')})`,
      select: 'tenant_id,status',
    }),
  ]);

  const seats = await Promise.all(
    tenants.map(async (t, i) => {
      const doTenant = contas.filter((a) => a.tenant_id === t.id);
      const estado = estadoDasContas(doTenant);
      // A conta que decide o estado e a que o painel mostra: ativa primeiro,
      // senao a mais recente (a lista ja vem por created_at desc).
      const principal =
        doTenant.find((a) => a.status === 'active') ??
        doTenant.find((a) => a.status === estado) ??
        doTenant[0];
      return {
        ref: await seatRef(t.id),
        // O id que o cliente passa na API para agir por esta conta (F2.42).
        account_id: await accountIdPublico(t.id),
        current: t.id === s.tenantId,
        position: i + 1,
        label: principal?.label ?? null,
        linkedin: estado,
        subscription:
          assinaturas.find((b) => b.tenant_id === t.id)?.status ?? 'none',
        connected_at: principal?.created_at ?? null,
      };
    }),
  );
  return c.json({ ok: true, data: { seats } });
});

// Autoriza a compra de um assento a mais: devolve um token de uso unico que o
// checkout exige para criar o tenant novo JA dentro deste grupo. Sem ele o
// checkout cria uma conta solta, como sempre fez.
//
// So quem tem assinatura ativa contrata outro assento: senao o "adicionar
// conta" viraria um caminho de compra sem pagar o primeiro.
portal.post('/seat', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  if ((await subscriptionStatus(c.env, s.tenantId)) !== 'active') {
    return c.json({ error: 'payment_required' }, 402);
  }
  const tentativas = await bumpAttempts(
    c.env.RATE_LIMIT,
    attemptKey('portal-seat', s.tenantId),
  );
  if (tentativas > MAX_SEAT_TOKENS_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  // Assento novo ocupa vaga nova na conta-mestra: o teto vale igual ao do
  // primeiro checkout. Aqui o assento AINDA nao existe, entao estourou quando
  // os ocupados ja alcancaram o teto.
  const seatCap = Number(c.env.SEAT_CAP ?? DEFAULT_SEAT_CAP);
  if (Number.isFinite(seatCap) && (await seatsInUse(c.env)) >= seatCap) {
    console.error('portal_seat_sold_out');
    return c.json({ error: 'sold_out' }, 503);
  }

  const criado = await createSeatToken(c.env, s.tenantId, SEAT_TOKEN_TTL_MS);
  return c.json({
    ok: true,
    data: { seat_token: criado.token, expires_at: criado.expiresAt },
  });
});

// Troca a sessao para outro assento DO MESMO GRUPO. A autorizacao vem da
// sessao atual: so um assento do grupo dela pode ser alvo, e a `ref` nao e
// reversivel para quem nao conhece o uuid. A sessao atual continua valida (o
// cliente pode voltar); quem quiser encerrar tudo usa "sair de todos".
portal.post('/switch', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  const semJson = jsonExigido(c);
  if (semJson) return semJson;
  const body = await lerCorpo(c);
  const ref = body?.ref;
  if (typeof ref !== 'string' || !SEAT_REF_FORMAT.test(ref)) {
    return c.json({ error: 'invalid_seat' }, 400);
  }
  const tentativas = await bumpAttempts(
    c.env.RATE_LIMIT,
    attemptKey('portal-switch', s.tenantId),
  );
  if (tentativas > MAX_SWITCH_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const tenants = await tenantsDoGrupo(c.env, s.tenantId);
  let alvo: string | null = null;
  for (const t of tenants) {
    if ((await seatRef(t.id)) === ref) {
      alvo = t.id;
      break;
    }
  }
  if (!alvo) {
    return c.json({ error: 'seat_not_found' }, 404);
  }
  if (alvo === s.tenantId) {
    return c.json({ error: 'already_current' }, 409);
  }

  const sessao = await createPortalToken(c.env, alvo);
  // A sessao de origem morre aqui (review F2.31): o painel sobrescreve o token
  // guardado no navegador, entao deixar a anterior viva por 14 dias so
  // acumulava credencial que o cliente nao alcanca mais por tela nenhuma.
  await supabaseUpdate(
    c.env,
    'portal_tokens',
    { token_hash: `eq.${s.tokenHash}`, tenant_id: `eq.${s.tenantId}` },
    { status: 'revoked' },
  ).catch(() => {
    console.error('portal_switch_revoke_failed');
  });
  return c.json({
    ok: true,
    data: { token: sessao.token, expires_at: sessao.expiresAt },
  });
});

// ---------------------------------------------------------------------------
// Assinatura pelo painel (F2.37). O cliente ve o que contratou e cancela
// sozinho, sem escrever para ninguem. Cancelar NAO corta na hora: o acesso
// vale ate o fim do periodo que ele ja pagou.
// ---------------------------------------------------------------------------

interface AssinaturaRow {
  billing_period?: string;
  plan_price_brl?: number;
  status: string;
  payment_method: string | null;
  provider: string | null;
  asaas_subscription_id: string | null;
  asaas_authorization_id: string | null;
  cakto_subscription_id: string | null;
  cakto_order_id?: string | null;
  access_until: string | null;
  grace_until?: string | null;
  created_at: string;
}

const METODO_LEGIVEL: Record<string, string> = {
  pix_automatic: 'Pix Automático',
  pix: 'Pix',
  card: 'Cartão de crédito',
};

function assinaturaDoTenant(env: Env, tenantId: string): Promise<AssinaturaRow[]> {
  return supabaseSelect<AssinaturaRow>(env, 'billing_subscriptions', {
    tenant_id: `eq.${tenantId}`,
    select:
      'status,payment_method,provider,asaas_subscription_id,asaas_authorization_id,cakto_subscription_id,access_until,grace_until,created_at,billing_period,plan_price_brl,cakto_order_id',
    limit: '1',
  });
}

// Direito de arrependimento: 7 dias depois de pagar a primeira compra (o
// pedido que abriu a assinatura, ou o da volta de quem cancelou). Ate quando
// vale, ou null. Sem credencial da Cakto nao ha como reembolsar daqui.
const PRAZO_REEMBOLSO_MS = 7 * 24 * 60 * 60 * 1000;

async function prazoDeReembolso(env: Env, linha: AssinaturaRow): Promise<string | null> {
  if (linha.provider !== 'cakto' || !linha.cakto_order_id) return null;
  if (!(env.CAKTO_CLIENT_ID && env.CAKTO_CLIENT_SECRET)) return null;
  const p = await cakto.pedido(env, linha.cakto_order_id).catch(() => null);
  const pagoEm = Date.parse(p?.paidAt ?? '');
  if (!p || p.status !== 'paid' || !Number.isFinite(pagoEm)) return null;
  const ate = pagoEm + PRAZO_REEMBOLSO_MS;
  return ate > Date.now() ? new Date(ate).toISOString() : null;
}

// O que a tela de assinatura mostra. Nenhum id do gateway sai daqui: so o que
// o cliente precisa para decidir (estado, valor, forma de pagamento, quando
// cai a proxima e ate quando o acesso vale se ele ja cancelou).
portal.get('/subscription', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  const linhas = await assinaturaDoTenant(c.env, s.tenantId);
  const linha = linhas[0];
  if (!linha) {
    return c.json({
      ok: true,
      data: { status: 'none', price: null, method: null, next_charge: null, access_until: null },
    });
  }

  // A proxima cobranca vem do gateway, e so quando ja existe assinatura la
  // (no Pix Automatico ela nasce depois da autorizacao). Falha de rede nao
  // derruba a tela: o campo volta nulo.
  let proxima: string | null = null;
  const gestaoHospedada = linha.provider === 'cakto' && !(c.env.CAKTO_CLIENT_ID && c.env.CAKTO_CLIENT_SECRET);
  if (linha.status === 'active' && !gestaoHospedada) {
    proxima = await provedorDoVinculo(linha).proximaCobranca(c.env, linha);
  }

  const preco = Number(linha.plan_price_brl ?? c.env.PLAN_PRICE_BRL ?? DEFAULT_PRICE_BRL);
  return c.json({
    ok: true,
    data: {
      status: linha.status,
      period: linha.billing_period ?? 'monthly',
      price: Number.isFinite(preco) ? preco : null,
      method: linha.payment_method ? (METODO_LEGIVEL[linha.payment_method] ?? null) : null,
      next_charge: proxima,
      access_until: linha.access_until,
      grace_until: linha.grace_until ?? null,
      payment_url: linha.provider === 'cakto' && linha.status === 'overdue' ? CAKTO_PAYMENT_PORTAL : null,
      can_reactivate: !!ofertaParaRetorno(c.env, linha),
      ...(gestaoHospedada && linha.status !== 'canceled' ? { management_url: CAKTO_PAYMENT_PORTAL } : {}),
      can_cancel: !gestaoHospedada && (linha.status === 'active' || linha.status === 'overdue'),
      refund_until: await prazoDeReembolso(c.env, linha),
    },
  });
});

// Cancelar a renovacao. Ordem importa: primeiro o gateway para de cobrar,
// depois marcamos. Se o gateway falhar, NAO marcamos nada: pior que nao
// cancelar e o cliente achar que cancelou e continuar sendo cobrado.
portal.post('/cancel', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  const tentativas = await bumpAttempts(
    c.env.RATE_LIMIT,
    attemptKey('portal-cancel', s.tenantId),
  );
  if (tentativas > MAX_CANCEL_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const linhas = await assinaturaDoTenant(c.env, s.tenantId);
  const linha = linhas[0];
  if (!linha) {
    return c.json({ error: 'subscription_not_found' }, 404);
  }
  if (linha.status === 'canceled') {
    return c.json({ ok: true, data: { status: 'canceled', access_until: linha.access_until } });
  }

  // Desliga tudo o que pode cobrar de novo, no gateway em que o vinculo nasceu.
  if (linha.provider === 'cakto' && !(c.env.CAKTO_CLIENT_ID && c.env.CAKTO_CLIENT_SECRET)) {
    return c.json({ error: 'manage_at_provider', management_url: CAKTO_PAYMENT_PORTAL }, 409);
  }
  const desligou = await provedorDoVinculo(linha).cancelarRenovacao(c.env, linha);
  if (!desligou) {
    console.error(`portal_cancel_gateway_failed: ${s.tenantId}`);
    return c.json({ error: 'billing_unavailable' }, 502);
  }

  await supabaseUpdate(
    c.env,
    'billing_subscriptions',
    { tenant_id: `eq.${s.tenantId}` },
    { status: 'canceled', updated_at: new Date().toISOString() },
  );

  // A conta NAO pausa agora: o periodo pago vale ate o fim (a faxina pausa
  // quando access_until vencer).
  return c.json({
    ok: true,
    data: { status: 'canceled', access_until: linha.access_until },
  });
});

// Reembolso nos 7 dias. Ordem: primeiro a assinatura para de cobrar, depois o
// pedido e reembolsado. Se o reembolso falhar, nao fica cobranca futura e o
// cliente tenta de novo; o periodo pago segue valendo ate ele conseguir.
portal.post('/refund', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  if ((await bumpAttempts(c.env.RATE_LIMIT, attemptKey('portal-refund', s.tenantId))) > MAX_CANCEL_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const linha = (await assinaturaDoTenant(c.env, s.tenantId))[0];
  if (!linha || !(await prazoDeReembolso(c.env, linha))) {
    return c.json({ error: 'refund_unavailable' }, 409);
  }

  if (linha.status !== 'canceled') {
    if (!(await provedorDoVinculo(linha).cancelarRenovacao(c.env, linha))) {
      console.error(`portal_refund_cancel_failed: ${s.tenantId}`);
      return c.json({ error: 'billing_unavailable' }, 502);
    }
    await aplicarEfeitoDeAcesso(c.env, { tenant_id: s.tenantId, status: linha.status }, { tipo: 'cancelado' });
  }

  if (!(await cakto.reembolsarPedido(c.env, linha.cakto_order_id!).catch(() => false))) {
    console.error(`portal_refund_failed: ${s.tenantId}`);
    return c.json({ error: 'billing_unavailable' }, 502);
  }
  await aplicarEfeitoDeAcesso(c.env, { tenant_id: s.tenantId, status: 'canceled' }, { tipo: 'estornado' });
  return c.json({ ok: true, data: { status: 'refunded' } });
});

// Sair: revoga a sessao usada. Com { "all": true }, revoga TODAS as
// credenciais do painel deste tenant (sessoes e links ainda nao usados): e o
// botao de panico se um link ou sessao vazou (review I1).
portal.post('/logout', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;

  const body = await lerCorpo(c);
  const todas = body?.all === true;
  if (todas) {
    // Botao de panico: cobre TODAS as contas do cliente, nao so o assento
    // aberto (review F2.31). Com dois assentos, revogar so um deixava as
    // sessoes das outras contas vivas justamente para quem suspeita de
    // vazamento. `in.(...)` numa chamada: o grupo tem no maximo o teto de
    // assentos da conta-mestra.
    const grupo = await tenantsDoGrupo(c.env, s.tenantId);
    const ids = grupo.length > 0 ? grupo.map((t) => t.id) : [s.tenantId];
    await supabaseUpdate(
      c.env,
      'portal_tokens',
      { tenant_id: `in.(${ids.join(',')})`, status: 'eq.active' },
      { status: 'revoked' },
    );
  } else {
    await supabaseUpdate(
      c.env,
      'portal_tokens',
      { token_hash: `eq.${s.tokenHash}`, tenant_id: `eq.${s.tenantId}` },
      { status: 'revoked' },
    );
  }
  return c.json({ ok: true, data: { all: todas } });
});

// Troca de link (e-mail) por sessao. Publica, sem X-PORTAL-TOKEN: a prova e o
// proprio link de uso unico. Mesmo teto de tokens invalidos do gate.
portal.post('/session', async (c) => {
  const kv = c.env.RATE_LIMIT;
  if (!kv) {
    return c.json({ error: 'rate_limit_unavailable' }, 500);
  }
  const semJson = jsonExigido(c);
  if (semJson) return semJson;

  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  if ((await bumpAttempts(kv, attemptKey('portal-session-ip', ip))) > MAX_SESSION_PER_IP) {
    return c.json({ error: 'rate_limited' }, 429);
  }
  const badKey = attemptKey('portal-bad-ip', ip);
  if (Number((await kv.get(badKey)) ?? '0') >= MAX_BAD_TOKENS_PER_IP) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const body = await lerCorpo(c);
  const token = body?.token;
  const troca =
    typeof token === 'string' && LINK_TOKEN_FORMAT.test(token)
      ? await exchangeLinkToken(c.env, token)
      : ({ motivo: 'inexistente' } as const);
  if ('motivo' in troca) {
    // Link usado ou vencido nao pune o IP (o cliente so clicou de novo).
    if (troca.motivo === 'inexistente') await bumpAttempts(kv, badKey);
    return c.json({ error: 'invalid_link' }, 401);
  }

  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, data: { token: troca.token, expires_at: troca.expiresAt } });
});

// "Entrar no painel": rota publica sem token. Resposta IGUAL exista ou nao
// conta com o e-mail (sem oraculo), e a busca + envio rodam depois da resposta
// para o tempo de resposta tambem nao denunciar.
portal.post('/login', async (c) => {
  const kv = c.env.RATE_LIMIT;
  if (!kv) {
    return c.json({ error: 'rate_limit_unavailable' }, 500);
  }
  // Sem application/json um form cross-site viraria "simple request".
  const semJson = jsonExigido(c);
  if (semJson) return semJson;

  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  if ((await bumpAttempts(kv, attemptKey('portal-login-ip', ip))) > MAX_LOGIN_PER_IP) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const body = await lerCorpo(c);
  if (!body) {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const { email } = body;
  if (typeof email !== 'string' || email.length > MAX_EMAIL || !emailValido(email.trim())) {
    return c.json({ error: 'invalid_email' }, 400);
  }
  if (!emailConfigured(c.env)) {
    return c.json({ error: 'email_unavailable' }, 503);
  }

  const normalizado = email.trim().toLowerCase();
  // Teto por e-mail (hash; KV nunca guarda dado pessoal em claro): ninguem
  // usa esta rota para lotar a caixa de um terceiro.
  // Por hora e nao por dia: o link e a recuperacao da senha, e tres pedidos de
  // um estranho deixavam o dono sem ela ate a virada (F2.48).
  const hora = new Date().toISOString().slice(11, 13);
  const porEmail = await bumpAttempts(
    kv,
    attemptKey('portal-login-email', `${await hashApiKey(normalizado)}:${hora}`),
  );
  if (porEmail <= MAX_LOGIN_PER_EMAIL) {
    fireAndForget(c, () => enviarLinkDeAcesso(c.env, normalizado));
  }
  return c.json({ ok: true });
});

// Entrar com e-mail e senha. Falha responde SEMPRE o mesmo 401, exista ou nao a
// conta, e os tetos abaixo contam igual nos dois casos (sem oraculo).
portal.post('/password-login', async (c) => {
  const kv = c.env.RATE_LIMIT;
  if (!kv) {
    return c.json({ error: 'rate_limit_unavailable' }, 500);
  }
  const semJson = jsonExigido(c);
  if (semJson) return semJson;

  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  if (
    (await bumpAttempts(kv, attemptKey('portal-password-ip', ip))) > MAX_PASSWORD_LOGIN_PER_IP
  ) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const body = await lerCorpo(c);
  if (!body) {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const { email, password } = body;
  if (typeof email !== 'string' || email.length > MAX_EMAIL || !emailValido(email.trim())) {
    return c.json({ error: 'invalid_email' }, 400);
  }
  if (typeof password !== 'string' || password.length === 0 || password.length > SENHA_MAX) {
    return c.json({ error: 'invalid_credentials' }, 401);
  }
  const normalizado = email.trim().toLowerCase();
  // Por e-mail E IP: so por e-mail, qualquer um trancava a conta alheia pelo dia.
  const porEmail = await bumpAttempts(
    kv,
    attemptKey('portal-password-email', await hashApiKey(`${normalizado}|${ip}`)),
  );
  if (porEmail > MAX_PASSWORD_LOGIN_PER_EMAIL_AND_IP) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const sessao = await entrarComSenha(c.env, normalizado, password);
  if (!sessao) {
    return c.json({ error: 'invalid_credentials' }, 401);
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, data: { token: sessao.token, expires_at: sessao.expiresAt } });
});

// Quem acabou de abrir o link enviado ao dono do grupo provou quem e: so assim
// se cria a senha, ou se troca sem a atual. Criar tambem exige porque uma
// sessao roubada (14 dias, encerravel) viraria acesso permanente.
function provouSerDono(s: PortalSession, dono: string | null): boolean {
  return (
    dono !== null &&
    s.contactEmail === dono &&
    s.verifiedAt !== null &&
    Date.now() - Date.parse(s.verifiedAt) < LOGIN_LINK_TTL_MS
  );
}

portal.get('/password', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const [versao, dono] = await Promise.all([
    versaoDaSenha(c.env, s.groupId),
    emailDoDono(c.env, s.tenantId),
  ]);
  return c.json({
    ok: true,
    data: {
      has_password: versao !== null,
      verified: provouSerDono(s, dono),
      owner_email: dono,
    },
  });
});

portal.put('/password', async (c) => {
  const s = await gate(c);
  if (s instanceof Response) return s;
  const semJson = jsonExigido(c);
  if (semJson) return semJson;

  const body = await lerCorpo(c);
  const nova = body?.password;
  const atual = body?.current_password;
  const dono = await emailDoDono(c.env, s.tenantId);
  if (!senhaAceitavel(nova, dono)) {
    return c.json({ error: 'weak_password' }, 400);
  }
  const verificada = provouSerDono(s, dono);
  // Contador proprio para quem provou: uma sessao roubada nao gasta o dele.
  const tentativas = await bumpAttempts(
    c.env.RATE_LIMIT,
    attemptKey(verificada ? 'portal-password-owner' : 'portal-password-change', s.groupId),
  );
  if (tentativas > MAX_PASSWORD_CHANGES_PER_TENANT) {
    return c.json({ error: 'rate_limited' }, 429);
  }

  const tinhaSenha = (await versaoDaSenha(c.env, s.groupId)) !== null;
  if (!verificada) {
    if (!tinhaSenha) {
      return c.json({ error: 'email_link_required' }, 403);
    }
    if (typeof atual !== 'string' || atual.length === 0) {
      return c.json({ error: 'current_password_required' }, 403);
    }
    // 403 e nao 401: a sessao continua boa, o painel nao deve deslogar.
    if (atual.length > SENHA_MAX || !(await conferirSenha(c.env, s.groupId, atual))) {
      return c.json({ error: 'wrong_password' }, 403);
    }
  }

  await gravarSenha(c.env, s.groupId, nova);
  // Quem entrou antes, com a senha antiga ou um link velho, sai.
  const grupo = await tenantsDoGrupo(c.env, s.tenantId);
  const ids = grupo.length > 0 ? grupo.map((t) => t.id) : [s.tenantId];
  await supabaseUpdate(
    c.env,
    'portal_tokens',
    {
      tenant_id: `in.(${ids.join(',')})`,
      token_hash: `neq.${s.tokenHash}`,
      status: 'eq.active',
    },
    { status: 'revoked' },
  );
  if (dono && emailConfigured(c.env)) {
    fireAndForget(c, () => avisarSenhaAlterada(c.env, dono, !tinhaSenha));
  }
  return c.json({ ok: true, data: { has_password: true } });
});

portal.post('/reactivate', async (c) => {
  const sessao = await gate(c);
  if (sessao instanceof Response) return sessao;
  const [linha] = await assinaturaDoTenant(c.env, sessao.tenantId);
  const oferta = linha && ofertaParaRetorno(c.env, linha);
  if (!oferta) return c.json({ error: 'reactivation_unavailable' }, 409);
  let url: string | null;
  try {
    url = await iniciarRetorno(c.env, sessao.tenantId, oferta);
  } catch (err) {
    if (err instanceof Error && err.message === 'sold_out') return c.json({ error: 'sold_out' }, 503);
    return c.json({ error: 'billing_unavailable' }, 502);
  }
  if (!url) return c.json({ error: 'reactivation_unavailable' }, 409);
  return c.json({ ok: true, data: { checkout_url: url } });
});
