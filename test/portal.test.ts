import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Env } from '../src/types';
import { memoryKV } from './helpers';
import { hashApiKey } from '../src/lib/hash';
import { enviarBoasVindas, seatRef } from '../src/lib/portal';
import { DAILY_LIMITS } from '../src/lib/limits';

// Painel do cliente (F2.20 + endurecimento F2.21): o cliente conecta o
// LinkedIn e gera a chave sem operador. Provam: a SESSAO do painel decide o
// tenant (nunca o request), so hash no banco, link do e-mail e de uso unico e
// nao serve como sessao, a chave so nasce com pagamento ativo + LinkedIn
// conectado, "sair de todos" derruba tudo, throttle em camadas e o "entrar"
// nao vira oraculo de e-mail.

type Row = Record<string, unknown>;
const db: Record<string, Row[]> = {};
let seq = 0;
let emailLigado = true;

function matches(row: Row, filters: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(filters)) {
    if (key === 'select' || key === 'limit' || key === 'order') continue;
    const cru = row[key];
    if (value === 'is.null') {
      if (cru !== null && cru !== undefined) return false;
      continue;
    }
    if (value === 'not.is.null') {
      if (cru === null || cru === undefined) return false;
      continue;
    }
    const atual = String(cru);
    if (value.startsWith('eq.')) {
      if (atual !== value.slice(3)) return false;
    } else if (value.startsWith('neq.')) {
      if (atual === value.slice(4)) return false;
    } else if (value.startsWith('gt.')) {
      if (!(atual > value.slice(3))) return false;
    } else if (value.startsWith('lt.')) {
      if (!(atual < value.slice(3))) return false;
    } else if (value.startsWith('in.(')) {
      if (!value.slice(4, -1).split(',').includes(atual)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function selecionar(table: string, filters: Record<string, string>): Row[] {
  let rows = (db[table] ?? []).filter((r) => matches(r, filters));
  if (filters.order === 'created_at.desc') {
    rows = [...rows].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  } else if (filters.order === 'created_at.asc') {
    rows = [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  }
  if (filters.limit) rows = rows.slice(0, Number(filters.limit));
  return rows.map((r) => ({ ...r }));
}

vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(async (_env: Env, table: string, filters: Record<string, string>) =>
    selecionar(table, filters),
  ),
  supabaseInsert: vi.fn(async (_env: Env, table: string, row: Row) => {
    seq += 1;
    const completo = {
      // uuid de verdade: rotas que validam o formato do id (DELETE
      // /portal/webhooks/:id) recusam qualquer outra coisa.
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      created_at: new Date(Date.UTC(2026, 8, 10, 12, 0, seq)).toISOString(),
      ...row,
    };
    (db[table] ??= []).push(completo);
    return [{ ...completo }];
  }),
  supabaseUpdate: vi.fn(
    async (_env: Env, table: string, filters: Record<string, string>, patch: Row) => {
      const rows = (db[table] ?? []).filter((r) => matches(r, filters));
      for (const r of rows) Object.assign(r, patch);
      return rows.map((r) => ({ ...r }));
    },
  ),
  supabaseRpcSelect: vi.fn(async (_env: Env, fn: string, args: Row) => {
    if (fn === 'check_portal_password') {
      const linha = (db.portal_passwords ?? []).find((p) => p.group_id === args.p_group);
      if (!linha) return [{ version: null }];
      linha.failed_count = Number(linha.failed_count) + 1;
      const ok = linha.password_hash === `bf:${args.p_digest}` && Number(linha.failed_count) <= Number(args.p_max);
      if (ok) linha.failed_count = 0;
      return [{ version: ok ? linha.updated_at : null }];
    }
    if (fn === 'find_portal_passwords') {
      return (db.tenants ?? [])
        .filter((t) => t.contact_email === args.p_email && t.status === 'active')
        .flatMap((t) => {
          const senha = (db.portal_passwords ?? []).find((p) => p.group_id === (t.group_id ?? t.id));
          const sub = (db.billing_subscriptions ?? []).find(
            (b) => b.tenant_id === t.id && b.status !== 'pending',
          );
          return senha && sub ? [{ group_id: senha.group_id, ...sub }] : [];
        });
    }
    if (fn === 'reserve_cakto_checkout') {
      db.billing_subscriptions!.push({ tenant_id: args.p_tenant, status: 'pending', provider: 'cakto' });
      return [{ reserved: true }];
    }
    if (fn !== 'find_tenants_by_contact_email') return [];
    const alvo = String(args.p_email).trim().toLowerCase();
    return (db.tenants ?? [])
      .filter((t) => t.contact_email === alvo && t.status === 'active')
      .map((t) => ({ id: t.id }));
  }),
  supabaseDelete: vi.fn(async (_env: Env, table: string, filters: Record<string, string>) => {
    db[table] = (db[table] ?? []).filter((r) => !matches(r, filters));
  }),
  supabaseRpc: vi.fn(async (_env: Env, fn: string, args: Row) => {
    if (fn !== 'set_portal_password') return;
    seq += 1;
    const nova = { group_id: args.p_group, password_hash: `bf:${args.p_digest}`, failed_count: 0, updated_at: `v${seq}` };
    db.portal_passwords = [
      ...(db.portal_passwords ?? []).filter((p) => p.group_id !== args.p_group),
      nova,
    ];
  }),
}));

vi.mock('../src/lib/unipile', () => ({
  createHostedAuthLink: vi.fn(
    async () =>
      new Response(JSON.stringify({ object: 'HostedAuthURL', url: 'https://wizard.example/xyz' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  ),
  getAccount: vi.fn(),
  listAccounts: vi.fn(async () => Response.json({ items: [] })),
}));

vi.mock('../src/lib/email', () => ({
  emailConfigured: vi.fn(() => emailLigado),
  sendEmail: vi.fn(async () => true),
}));

vi.mock('../src/lib/asaas', () => ({
  createCustomer: vi.fn(async () => 'cus_extra'),
  createPixAutomaticAuthorization: vi.fn(async () => ({ authorizationId: 'auth_extra', qr: null })),
  updateCustomerEmail: vi.fn(async () => true),
  getSubscription: vi.fn(async () => ({
    nextDueDate: '2026-10-13',
    billingType: 'PIX',
    status: 'ACTIVE',
  })),
  cancelSubscription: vi.fn(async () => true),
  cancelPixAutomaticAuthorization: vi.fn(async () => true),
}));

import app from '../src/index';
import { createHostedAuthLink } from '../src/lib/unipile';
import { sendEmail } from '../src/lib/email';
import {
  createCustomer,
  updateCustomerEmail,
  cancelSubscription,
  cancelPixAutomaticAuthorization,
} from '../src/lib/asaas';

const TOKEN_A = `lk_portal_${'a'.repeat(64)}`;
const TOKEN_B = `lk_portal_${'b'.repeat(64)}`;
const TOKEN_C = `lk_portal_${'c'.repeat(64)}`;
const FUTURO = '2099-01-01T00:00:00.000Z';
const PASSADO = '2000-01-01T00:00:00.000Z';

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    ENVIRONMENT: 'test',
    UNIPILE_DSN: 'apiX.unipile.com:0000',
    UNIPILE_MASTER_TOKEN: 'master-token-nunca-vaza',
    SUPABASE_URL: 'https://fake.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-nunca-vaza',
    RATE_LIMIT: memoryKV(),
    PUBLIC_BASE_URL: 'https://api.example.workers.dev',
    PORTAL_URL: 'https://site.example/painel.html',
    ...overrides,
  } as Env;
}

function req(
  path: string,
  opts: {
    method?: string;
    token?: string;
    body?: unknown;
    origin?: string;
    ip?: string;
    contentType?: string;
  } = {},
  env: Env = baseEnv(),
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers['X-PORTAL-TOKEN'] = opts.token;
  if (opts.origin) headers.Origin = opts.origin;
  if (opts.ip) headers['CF-Connecting-IP'] = opts.ip;
  if (opts.body !== undefined) headers['content-type'] = opts.contentType ?? 'application/json';
  return app.request(
    path,
    {
      method: opts.method ?? 'GET',
      headers,
      body:
        opts.body === undefined
          ? undefined
          : typeof opts.body === 'string'
            ? opts.body
            : JSON.stringify(opts.body),
    },
    env,
  );
}

async function linkDoTenant(tenantId: string, extra: Row = {}): Promise<string> {
  seq += 1;
  const token = `lk_plink_${String(seq).padStart(64, '0')}`;
  db.portal_tokens!.push({
    id: `pl-${seq}`,
    tenant_id: tenantId,
    token_hash: await hashApiKey(token),
    kind: 'link',
    status: 'active',
    expires_at: FUTURO,
    ...extra,
  });
  return token;
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  for (const k of Object.keys(db)) delete db[k];
  seq = 0;
  emailLigado = true;
  vi.clearAllMocks();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  // Tenant A: pagou, ainda sem LinkedIn e sem chave (o caso do onboarding).
  // Tenant B: pagou, LinkedIn conectado, com uma chave ativa.
  db.tenants = [
    { id: 'tA', name: 'Cliente A', status: 'active', contact_email: 'a@example.com', daily_message_limit: null, daily_invitation_limit: null, created_at: '2026-09-01T00:00:00.000Z' },
    { id: 'tB', name: 'Cliente B', status: 'active', contact_email: 'b@example.com', daily_message_limit: 100, daily_invitation_limit: null, created_at: '2026-09-01T00:00:00.000Z' },
  ];
  db.portal_tokens = [
    { id: 'pt-a', tenant_id: 'tA', token_hash: await hashApiKey(TOKEN_A), kind: 'session', status: 'active', expires_at: FUTURO },
    { id: 'pt-b', tenant_id: 'tB', token_hash: await hashApiKey(TOKEN_B), kind: 'session', status: 'active', expires_at: FUTURO },
  ];
  db.billing_subscriptions = [
    { tenant_id: 'tA', status: 'active', asaas_customer_id: 'cus_A' },
    { tenant_id: 'tB', status: 'active', asaas_customer_id: 'cus_B' },
  ];
  db.connected_accounts = [
    { id: 'ca-b', tenant_id: 'tB', unipile_account_id: 'ua-b', provider: 'linkedin', status: 'active', created_at: '2026-09-02T00:00:00.000Z' },
  ];
  db.api_keys = [
    { id: 'k-b', tenant_id: 'tB', key_hash: 'hash-antigo-b', status: 'active', created_at: '2026-09-01T00:00:00.000Z' },
  ];
  db.connect_tokens = [];
  db.usage_daily = [];
});

afterEach(() => {
  // Log nunca carrega credencial do painel, e-mail do cliente nem id da origem.
  for (const call of errorSpy.mock.calls) {
    const line = String(call[0]);
    expect(line).not.toContain('lk_portal_');
    expect(line).not.toContain('lk_plink_');
    expect(line).not.toContain('@example.com');
    expect(line).not.toContain('ua-');
  }
  errorSpy.mockRestore();
});

describe('portal: autenticacao por sessao', () => {
  it('sem KV responde 500 (fail-closed)', async () => {
    const env = baseEnv({ RATE_LIMIT: undefined as unknown as KVNamespace });
    const res = await req('/portal/status', { token: TOKEN_A }, env);
    expect(res.status).toBe(500);
  });

  it('sem token: 401 missing_portal_token', async () => {
    const res = await req('/portal/status');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'missing_portal_token' });
  });

  it('inexistente, expirado, revogado, de tenant suspenso ou LINK no lugar de sessao: 401 igual', async () => {
    const expirado = `lk_portal_${'c'.repeat(64)}`;
    const revogado = `lk_portal_${'d'.repeat(64)}`;
    const suspenso = `lk_portal_${'e'.repeat(64)}`;
    db.tenants!.push({ id: 'tS', name: 'Suspenso', status: 'suspended' });
    db.portal_tokens!.push(
      { id: 'x1', tenant_id: 'tA', token_hash: await hashApiKey(expirado), kind: 'session', status: 'active', expires_at: PASSADO },
      { id: 'x2', tenant_id: 'tA', token_hash: await hashApiKey(revogado), kind: 'session', status: 'revoked', expires_at: FUTURO },
      { id: 'x3', tenant_id: 'tS', token_hash: await hashApiKey(suspenso), kind: 'session', status: 'active', expires_at: FUTURO },
    );
    const link = await linkDoTenant('tA');
    for (const token of [`lk_portal_${'f'.repeat(64)}`, expirado, revogado, suspenso, link]) {
      const res = await req('/portal/status', { token });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_portal_token' });
    }
  });

  it('muitos tokens invalidos do mesmo IP: 429 antes do banco, ate para sessao valida', async () => {
    const env = baseEnv();
    for (let i = 0; i < 30; i++) {
      await req('/portal/status', { token: `lk_portal_errado${i}`, ip: '7.7.7.7' }, env);
    }
    const res = await req('/portal/status', { token: TOKEN_A, ip: '7.7.7.7' }, env);
    expect(res.status).toBe(429);
    const outro = await req('/portal/status', { token: TOKEN_A, ip: '8.8.8.8' }, env);
    expect(outro.status).toBe(200);
  });

  it('sessao revogada ou vencida (cliente com dado velho) NAO pune o IP', async () => {
    const velha = `lk_portal_${'7'.repeat(64)}`;
    db.portal_tokens!.push({
      id: 'x-velha',
      tenant_id: 'tA',
      token_hash: await hashApiKey(velha),
      kind: 'session',
      status: 'revoked',
      expires_at: FUTURO,
    });
    const env = baseEnv();
    for (let i = 0; i < 40; i++) {
      expect((await req('/portal/status', { token: velha, ip: '7.7.7.8' }, env)).status).toBe(401);
    }
    expect((await req('/portal/status', { token: TOKEN_A, ip: '7.7.7.8' }, env)).status).toBe(200);
  });

  it('CORS: origem fora da allowlist e recusada; preflight libera o header e o PUT', async () => {
    const fora = await req('/portal/status', { token: TOKEN_A, origin: 'https://site-malicioso.com' });
    expect(fora.status).toBe(403);

    const preflight = await app.request(
      '/portal/email',
      { method: 'OPTIONS', headers: { Origin: 'https://linkedapi-site.pages.dev' } },
      baseEnv(),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('x-portal-token');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('PUT');
  });
});

describe('POST /portal/session (link do e-mail -> sessao)', () => {
  it('troca link valido por sessao nova; o link morre no primeiro uso', async () => {
    const env = baseEnv();
    const link = await linkDoTenant('tA');
    const res = await req('/portal/session', { method: 'POST', body: { token: link } }, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as { data: { token: string } };
    expect(body.data.token).toMatch(/^lk_portal_[0-9a-f]{64}$/);

    const hashNova = await hashApiKey(body.data.token);
    expect(db.portal_tokens!.find((t) => t.token_hash === hashNova)).toMatchObject({
      tenant_id: 'tA',
      kind: 'session',
      status: 'active',
    });
    const hashLink = await hashApiKey(link);
    expect(db.portal_tokens!.find((t) => t.token_hash === hashLink)!.status).toBe('used');

    expect((await req('/portal/status', { token: body.data.token }, env)).status).toBe(200);
    const denovo = await req('/portal/session', { method: 'POST', body: { token: link } }, env);
    expect(denovo.status).toBe(401);
    expect(await denovo.json()).toEqual({ error: 'invalid_link' });
  });

  it('link expirado, revogado ou uma SESSAO no lugar do link: 401', async () => {
    const expirado = await linkDoTenant('tA', { expires_at: PASSADO });
    const revogado = await linkDoTenant('tA', { status: 'revoked' });
    for (const token of [expirado, revogado, TOKEN_A, 'lixo']) {
      const res = await req('/portal/session', { method: 'POST', body: { token } });
      expect(res.status).toBe(401);
    }
  });

  it('content-type nao-json: 415', async () => {
    const res = await req('/portal/session', {
      method: 'POST',
      body: 'token=x',
      contentType: 'text/plain',
    });
    expect(res.status).toBe(415);
  });
});

describe('GET /portal/status', () => {
  it('mostra o estado da conta sem ids internos e sem cache', async () => {
    db.usage_daily!.push({
      tenant_id: 'tB',
      action: 'messages',
      day: new Date().toISOString().slice(0, 10),
      count: 7,
    });
    const res = await req('/portal/status', { token: TOKEN_B });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      ok: true,
      data: {
        name: 'Cliente B',
        email: 'b@example.com',
        subscription: 'active',
        paid_access: true,
        access_until: null,
        linkedin: 'active',
        has_key: true,
        // Override do tenant nas duas acoes da V1; as demais no default.
        limits: { ...DAILY_LIMITS, messages: 100, invitations: 30 },
        // Uso de hoje de toda acao com limite (F2.41): zero onde nao houve.
        usage_today: {
          ...Object.fromEntries(Object.keys(DAILY_LIMITS).map((a) => [a, 0])),
          messages: 7,
        },
        docs_url: 'http://localhost/docs',
        email_login: true,
      },
    });
    expect(text).not.toContain('ua-b');
    expect(text).not.toContain('tB');
    expect(text).not.toContain('hash-antigo-b');
  });

  it('cliente recem-chegado: assinatura pendente, sem LinkedIn, sem chave', async () => {
    db.billing_subscriptions![0]!.status = 'pending';
    const res = await req('/portal/status', { token: TOKEN_A });
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ subscription: 'pending', linkedin: 'none', has_key: false });
  });
});

describe('POST /portal/connect', () => {
  it('pagamento ainda pendente: 402, nenhum link gerado', async () => {
    db.billing_subscriptions![0]!.status = 'pending';
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(402);
    expect(createHostedAuthLink).not.toHaveBeenCalled();
  });

  it('pago e sem conta: link do wizard para o tenant da SESSAO, nunca o do corpo', async () => {
    const res = await req('/portal/connect', {
      method: 'POST',
      token: TOKEN_A,
      body: { tenant_id: 'tB', account_id: 'ua-b' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ url: 'https://wizard.example/xyz', reconnect: false });

    expect(db.connect_tokens).toHaveLength(1);
    expect(db.connect_tokens![0]).toMatchObject({ tenant_id: 'tA', purpose: 'create', status: 'pending' });
    expect(String(db.connect_tokens![0]!.token_hash)).toMatch(/^[0-9a-f]{64}$/);

    const enviado = vi.mocked(createHostedAuthLink).mock.calls[0]![1] as Record<string, unknown>;
    expect(enviado).toMatchObject({
      type: 'create',
      providers: ['LINKEDIN'],
      notify_url: 'https://api.example.workers.dev/hooks/connect',
      success_redirect_url: 'https://site.example/painel.html?conectado=1',
      single_use: true,
    });
    expect(String(enviado.name)).toMatch(/^lk_conn_[0-9a-f]{64}$/);
    expect(enviado).not.toHaveProperty('reconnect_account');
  });

  it('sessao caida: link de RECONEXAO da conta do proprio tenant, sem vazar o id', async () => {
    db.connected_accounts!.push({
      id: 'ca-a',
      tenant_id: 'tA',
      unipile_account_id: 'ua-a',
      provider: 'linkedin',
      status: 'disconnected',
      created_at: '2026-09-03T00:00:00.000Z',
    });
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('ua-a');
    expect(JSON.parse(text).data.reconnect).toBe(true);
    const enviado = vi.mocked(createHostedAuthLink).mock.calls[0]![1] as Record<string, unknown>;
    expect(enviado).toMatchObject({ type: 'reconnect', reconnect_account: 'ua-a' });
    expect(db.connect_tokens![0]).toMatchObject({ tenant_id: 'tA', purpose: 'reconnect' });
  });

  it('F2.40: conta apagada na origem nao vira beco sem saida, sai conexao nova', async () => {
    db.connected_accounts!.push({
      id: 'ca-a',
      tenant_id: 'tA',
      unipile_account_id: 'ua-sumida',
      provider: 'linkedin',
      status: 'disconnected',
      created_at: '2026-09-03T00:00:00.000Z',
    });
    // Reconectar uma conta que nao existe mais e recusado pela origem.
    vi.mocked(createHostedAuthLink).mockImplementationOnce(
      async () => new Response('{}', { status: 404 }),
    );

    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { url: string; reconnect: boolean } };
    expect(body.data.url).toContain('wizard.example');

    const tentativas = vi.mocked(createHostedAuthLink).mock.calls;
    expect(tentativas).toHaveLength(2);
    expect(tentativas[0]![1]).toMatchObject({ type: 'reconnect' });
    expect(tentativas[1]![1]).toMatchObject({ type: 'create' });
    expect(tentativas[1]![1]).not.toHaveProperty('reconnect_account');
  });

  it('F2.40: a saida de emergencia ainda respeita o teto de seats', async () => {
    db.connected_accounts!.push({
      id: 'ca-a',
      tenant_id: 'tA',
      unipile_account_id: 'ua-sumida',
      provider: 'linkedin',
      status: 'disconnected',
      created_at: '2026-09-03T00:00:00.000Z',
    });
    vi.mocked(createHostedAuthLink).mockImplementationOnce(
      async () => new Response('{}', { status: 404 }),
    );

    const res = await req(
      '/portal/connect',
      { method: 'POST', token: TOKEN_A },
      baseEnv({ SEAT_CAP: '1' }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'sold_out' });
  });

  it('LinkedIn ja conectado: 409', async () => {
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_B });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already_connected' });
  });

  it('I4: seats contam quem pagou e ainda vai conectar; acima do teto, 503 sem link', async () => {
    // tA (pago, sem conta) + tB (conta ativa) = 2 seats; teto 1.
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A }, baseEnv({ SEAT_CAP: '1' }));
    expect(res.status).toBe(503);
    expect(createHostedAuthLink).not.toHaveBeenCalled();
    // No teto exato (2), o proprio tenant ja esta contado: segue.
    const ok = await req('/portal/connect', { method: 'POST', token: TOKEN_A }, baseEnv({ SEAT_CAP: '2' }));
    expect(ok.status).toBe(200);
  });

  it('sem PUBLIC_BASE_URL: 503 connect_unavailable (o notify nao teria para onde voltar)', async () => {
    const res = await req(
      '/portal/connect',
      { method: 'POST', token: TOKEN_A },
      baseEnv({ PUBLIC_BASE_URL: undefined }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'connect_unavailable' });
  });

  it('teto de links por tenant/dia: a 11a tentativa responde 429', async () => {
    const env = baseEnv();
    for (let i = 0; i < 10; i++) {
      const ok = await req('/portal/connect', { method: 'POST', token: TOKEN_A }, env);
      expect(ok.status).toBe(200);
    }
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A }, env);
    expect(res.status).toBe(429);
  });
});

describe('POST /portal/key', () => {
  it('sem LinkedIn conectado: 409, nenhuma chave criada', async () => {
    const res = await req('/portal/key', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'linkedin_not_connected' });
    expect(db.api_keys).toHaveLength(1);
  });

  it('assinatura em atraso: 402', async () => {
    db.billing_subscriptions![1]!.status = 'overdue';
    const res = await req('/portal/key', { method: 'POST', token: TOKEN_B });
    expect(res.status).toBe(402);
  });

  it('gera a chave UMA vez, guarda so o hash e revoga so as chaves do proprio tenant', async () => {
    db.api_keys!.push({ id: 'k-a', tenant_id: 'tA', key_hash: 'hash-de-a', status: 'active', created_at: '2026-09-01T00:00:00.000Z' });
    const env = baseEnv();
    const res = await req(
      '/portal/key',
      // Tentativa de agir em outro tenant pelo corpo: ignorada.
      { method: 'POST', token: TOKEN_B, body: { tenant_id: 'tA' } },
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as { data: { api_key: string } };
    expect(body.data.api_key).toMatch(/^lk_live_[0-9a-f]{64}$/);

    const nova = db.api_keys!.find((k) => k.id !== 'k-b' && k.id !== 'k-a')!;
    expect(nova.tenant_id).toBe('tB');
    expect(nova.key_hash).toBe(await hashApiKey(body.data.api_key));
    expect(JSON.stringify(db.api_keys)).not.toContain(body.data.api_key);

    expect(db.api_keys!.find((k) => k.id === 'k-b')!.status).toBe('revoked');
    expect(db.api_keys!.find((k) => k.id === 'k-a')!.status).toBe('active');
    // A trava foi liberada no fim.
    expect(await env.RATE_LIMIT.get('portal:key:lock:tB')).toBeNull();
  });

  it('M2: com geracao em andamento para o tenant, 409 key_in_progress sem mexer nas chaves', async () => {
    const env = baseEnv();
    await env.RATE_LIMIT.put('portal:key:lock:tB', '1');
    const res = await req('/portal/key', { method: 'POST', token: TOKEN_B }, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'key_in_progress' });
    expect(db.api_keys).toHaveLength(1);
    expect(db.api_keys![0]!.status).toBe('active');
  });

  it('teto de chaves por tenant/dia: a 6a responde 429', async () => {
    const env = baseEnv();
    for (let i = 0; i < 5; i++) {
      expect((await req('/portal/key', { method: 'POST', token: TOKEN_B }, env)).status).toBe(200);
    }
    const res = await req('/portal/key', { method: 'POST', token: TOKEN_B }, env);
    expect(res.status).toBe(429);
  });
});

describe('PUT /portal/email (I2: corrigir erro de digitacao)', () => {
  it('antes do primeiro pagamento: corrige no Asaas E no banco, normalizado', async () => {
    db.billing_subscriptions![0]!.status = 'pending';
    const res = await req(
      '/portal/email',
      { method: 'PUT', token: TOKEN_A, body: { email: ' Certo@Example.com ' } },
      baseEnv({ ASAAS_API_KEY: 'asaas-key' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { email: 'certo@example.com' } });
    // O cliente do Asaas DESTE tenant (e para la que vao as faturas).
    expect(updateCustomerEmail).toHaveBeenCalledWith(expect.anything(), 'cus_A', 'certo@example.com');
    expect(db.tenants!.find((t) => t.id === 'tA')!.contact_email).toBe('certo@example.com');
    // So o tenant da sessao.
    expect(db.tenants!.find((t) => t.id === 'tB')!.contact_email).toBe('b@example.com');
  });

  it('F2.23: Asaas recusou a troca -> 502 e NADA muda no banco', async () => {
    db.billing_subscriptions![0]!.status = 'pending';
    vi.mocked(updateCustomerEmail).mockResolvedValueOnce(false);
    const res = await req(
      '/portal/email',
      { method: 'PUT', token: TOKEN_A, body: { email: 'novo@example.com' } },
      baseEnv({ ASAAS_API_KEY: 'asaas-key' }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'billing_unavailable' });
    expect(db.tenants!.find((t) => t.id === 'tA')!.contact_email).toBe('a@example.com');
  });

  it('depois do pagamento: 409 email_locked e nada muda', async () => {
    const res = await req('/portal/email', {
      method: 'PUT',
      token: TOKEN_A,
      body: { email: 'outro@example.com' },
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'email_locked' });
    expect(db.tenants!.find((t) => t.id === 'tA')!.contact_email).toBe('a@example.com');
  });

  it('e-mail invalido: 400', async () => {
    db.billing_subscriptions![0]!.status = 'pending';
    const res = await req('/portal/email', { method: 'PUT', token: TOKEN_A, body: { email: 'x' } });
    expect(res.status).toBe(400);
  });
});

describe('webhooks por evento pelo painel (F2.43)', () => {
  const criar = (body: Record<string, unknown>, token = TOKEN_A, env = baseEnv()) =>
    req('/portal/webhooks', { method: 'POST', token, body }, env);
  const valido = {
    name: 'CRM',
    url: 'https://cliente-a.example/hook',
    events: ['message.received', 'message.read'],
  };

  it('POST cria no tenant da SESSAO, com secret novo mostrado uma vez; GET lista sem o secret', async () => {
    const env = baseEnv();
    const res = await criar({ ...valido, tenant_id: 'tB' }, TOKEN_A, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({
      name: 'CRM',
      url: 'https://cliente-a.example/hook',
      events: ['message.received', 'message.read'],
    });
    expect(body.data.secret).toMatch(/^lk_whsec_[0-9a-f]{64}$/);
    expect(db.client_webhooks!.map((w) => w.tenant_id)).toEqual(['tA']);

    const get = await req('/portal/webhooks', { token: TOKEN_A }, env);
    const text = await get.text();
    const lista = JSON.parse(text) as { data: { webhooks: Row[]; events: string[] } };
    expect(lista.data.webhooks).toHaveLength(1);
    expect(lista.data.webhooks[0]).toMatchObject({ name: 'CRM', events: ['message.received', 'message.read'] });
    expect(lista.data.events).toContain('relation.new');
    expect(text).not.toContain('lk_whsec_');

    // B nao ve o webhook de A.
    const deB = await req('/portal/webhooks', { token: TOKEN_B }, env);
    expect(((await deB.json()) as { data: { webhooks: Row[] } }).data.webhooks).toEqual([]);
  });

  it('eventos: grava na ordem do catalogo, sem repetir', async () => {
    const res = await criar({ ...valido, events: ['message.read', 'account.disconnected', 'message.read'] });
    expect(res.status).toBe(200);
    expect(db.client_webhooks![0]!.events).toEqual(['account.disconnected', 'message.read']);
  });

  it.each([
    [{ events: [] }, 'invalid_events'],
    [{ events: ['message.received', 'email.sent'] }, 'invalid_events'],
    [{ events: 'message.received' }, 'invalid_events'],
    [{ name: '' }, 'invalid_name'],
    [{ name: 'x'.repeat(61) }, 'invalid_name'],
    [{ url: 'http://cliente.example/hook' }, 'invalid_url'],
    [{ url: 'https://10.0.0.1/hook' }, 'invalid_url'],
  ])('pedido invalido %j -> %s, nada gravado', async (troca, erro) => {
    const res = await criar({ ...valido, ...troca });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: erro });
    expect(db.client_webhooks ?? []).toEqual([]);
  });

  it('teto de webhooks por conta: 409 webhook_limit', async () => {
    const env = baseEnv();
    for (let i = 0; i < 10; i++) {
      expect((await criar({ ...valido, name: `W${i}` }, TOKEN_A, env)).status).toBe(200);
    }
    const res = await criar(valido, TOKEN_A, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'webhook_limit' });
  });

  it('DELETE remove so o webhook da propria conta', async () => {
    const env = baseEnv();
    const a = (await (await criar(valido, TOKEN_A, env)).json()) as { data: { id: string } };
    const b = (await (await criar(valido, TOKEN_B, env)).json()) as { data: { id: string } };

    // A tentando apagar o de B: 404, e o de B continua.
    const alheio = await req(`/portal/webhooks/${b.data.id}`, { method: 'DELETE', token: TOKEN_A }, env);
    expect(alheio.status).toBe(404);
    expect(db.client_webhooks).toHaveLength(2);

    const res = await req(`/portal/webhooks/${a.data.id}`, { method: 'DELETE', token: TOKEN_A }, env);
    expect(res.status).toBe(200);
    expect(db.client_webhooks!.map((w) => w.tenant_id)).toEqual(['tB']);
  });

  it('DELETE com id fora do formato: 404 sem consultar nada', async () => {
    const res = await req('/portal/webhooks/nao-e-uuid', { method: 'DELETE', token: TOKEN_A });
    expect(res.status).toBe(404);
  });

  it('caminho de antes (PUT/GET/DELETE /portal/webhook) opera no webhook principal', async () => {
    const env = baseEnv();
    const put = await req(
      '/portal/webhook',
      { method: 'PUT', token: TOKEN_A, body: { url: 'https://a.example/antigo' } },
      env,
    );
    expect(put.status).toBe(200);
    expect(db.client_webhooks).toHaveLength(1);
    expect(db.client_webhooks![0]).toMatchObject({
      tenant_id: 'tA',
      url: 'https://a.example/antigo',
      events: ['message.received', 'account.disconnected', 'account.reconnected'],
    });
    const get = await req('/portal/webhook', { token: TOKEN_A }, env);
    expect(await get.json()).toEqual({
      ok: true,
      data: { url: 'https://a.example/antigo', configured: true },
    });

    // PUT de novo troca a URL do MESMO webhook, com secret novo.
    const secretAntes = db.client_webhooks![0]!.secret;
    await req('/portal/webhook', { method: 'PUT', token: TOKEN_A, body: { url: 'https://a.example/novo' } }, env);
    expect(db.client_webhooks).toHaveLength(1);
    expect(db.client_webhooks![0]!.url).toBe('https://a.example/novo');
    expect(db.client_webhooks![0]!.secret).not.toBe(secretAntes);

    const del = await req('/portal/webhook', { method: 'DELETE', token: TOKEN_A }, env);
    expect(del.status).toBe(200);
    expect(db.client_webhooks).toEqual([]);
  });

  it('preflight libera DELETE para a landing', async () => {
    const res = await app.request(
      '/portal/webhooks/x',
      { method: 'OPTIONS', headers: { Origin: 'https://landing-api-linkedin.vercel.app' } },
      baseEnv(),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('DELETE');
  });
});

describe('POST /portal/logout', () => {
  it('revoga so a sessao usada; a proxima chamada com ela da 401', async () => {
    const env = baseEnv();
    const res = await req('/portal/logout', { method: 'POST', token: TOKEN_A }, env);
    expect(res.status).toBe(200);
    expect(db.portal_tokens!.find((t) => t.id === 'pt-a')!.status).toBe('revoked');
    expect(db.portal_tokens!.find((t) => t.id === 'pt-b')!.status).toBe('active');
    expect((await req('/portal/status', { token: TOKEN_A }, env)).status).toBe(401);
  });

  it('I1: sair de todos derruba todas as sessoes e links do tenant, e so dele', async () => {
    const outraSessao = `lk_portal_${'9'.repeat(64)}`;
    db.portal_tokens!.push({
      id: 'pt-a2',
      tenant_id: 'tA',
      token_hash: await hashApiKey(outraSessao),
      kind: 'session',
      status: 'active',
      expires_at: FUTURO,
    });
    const link = await linkDoTenant('tA');
    const env = baseEnv();

    const res = await req('/portal/logout', { method: 'POST', token: TOKEN_A, body: { all: true } }, env);
    expect(res.status).toBe(200);
    for (const t of db.portal_tokens!.filter((t) => t.tenant_id === 'tA')) {
      expect(t.status).toBe('revoked');
    }
    expect(db.portal_tokens!.find((t) => t.id === 'pt-b')!.status).toBe('active');
    expect((await req('/portal/status', { token: outraSessao }, env)).status).toBe(401);
    expect((await req('/portal/session', { method: 'POST', body: { token: link } }, env)).status).toBe(401);
  });
});

describe('POST /portal/login', () => {
  it('e-mail de cliente pago: envia LINK de uso unico que vira sessao (resposta generica)', async () => {
    const env = baseEnv();
    const res = await req('/portal/login', { method: 'POST', body: { email: '  A@Example.com ' } }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const msg = vi.mocked(sendEmail).mock.calls[0]![1];
    expect(msg.to).toBe('a@example.com');
    const achado = msg.text.match(/https:\/\/site\.example\/painel\.html#t=(lk_plink_[0-9a-f]{64})/);
    expect(achado).not.toBeNull();

    const linkRow = db.portal_tokens!.find((t) => t.kind === 'link');
    expect(linkRow).toMatchObject({ tenant_id: 'tA', status: 'active' });
    expect(JSON.stringify(db.portal_tokens)).not.toContain(achado![1]);

    const troca = await req('/portal/session', { method: 'POST', body: { token: achado![1] } }, env);
    expect(troca.status).toBe(200);
  });

  it('e-mail desconhecido ou de quem nunca pagou: MESMA resposta, nada enviado', async () => {
    db.billing_subscriptions![1]!.status = 'pending';
    for (const email of ['ninguem@example.com', 'b@example.com']) {
      const res = await req('/portal/login', { method: 'POST', body: { email } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sem e-mail configurado: 503 email_unavailable (a landing mostra o contato)', async () => {
    emailLigado = false;
    const res = await req('/portal/login', { method: 'POST', body: { email: 'a@example.com' } });
    expect(res.status).toBe(503);
  });

  it('content-type nao-json: 415; e-mail invalido: 400', async () => {
    const r1 = await req('/portal/login', {
      method: 'POST',
      body: 'email=a@example.com',
      contentType: 'text/plain',
    });
    expect(r1.status).toBe(415);
    const r2 = await req('/portal/login', { method: 'POST', body: { email: 'nao-e-email' } });
    expect(r2.status).toBe(400);
  });

  it('teto por e-mail: a caixa de ninguem e lotada (4a tentativa nao envia)', async () => {
    const env = baseEnv();
    for (let i = 0; i < 4; i++) {
      await req('/portal/login', { method: 'POST', body: { email: 'a@example.com' }, ip: `1.1.1.${i}` }, env);
    }
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(sendEmail).toHaveBeenCalledTimes(3);
  });
});

// F2.29: assentos adicionais. 1 assento = 1 tenant; o grupo so liga os
// assentos do mesmo cliente para o painel listar e alternar. O que estes
// testes seguram: nenhum tenant_id sai na resposta, a troca so alcanca o
// PROPRIO grupo, o token de assento e de uso unico e so hash no banco, e
// contratar mais um exige assinatura ativa e vaga na conta-mestra.
describe('portal: assentos (F2.29)', () => {
  async function grupoDeDois() {
    // tA e tC no mesmo grupo (tA abriu). tC ja conectou o LinkedIn.
    db.tenants!.push({
      id: 'tC',
      name: 'Cliente A',
      status: 'active',
      contact_email: 'a@example.com',
      group_id: 'tA',
      daily_message_limit: null,
      daily_invitation_limit: null,
      created_at: '2026-09-05T00:00:00.000Z',
    });
    for (const t of db.tenants!) if (t.id === 'tA') t.group_id = 'tA';
    db.billing_subscriptions!.push({ tenant_id: 'tC', status: 'active', asaas_customer_id: 'cus_A' });
    db.connected_accounts!.push({
      id: 'ca-c',
      tenant_id: 'tC',
      unipile_account_id: 'ua-c',
      provider: 'linkedin',
      status: 'active',
      label: 'Fulano de Tal',
      created_at: '2026-09-06T00:00:00.000Z',
    });
  }

  it('lista so o proprio assento quando o cliente tem um so', async () => {
    const res = await req('/portal/seats', { token: TOKEN_A });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { seats: Row[] } };
    expect(body.data.seats).toHaveLength(1);
    expect(body.data.seats[0]).toMatchObject({ current: true, position: 1, linkedin: 'none' });
  });

  it('lista os dois assentos do grupo, com rotulo e estado de cada um, e sem tenant_id', async () => {
    await grupoDeDois();
    const res = await req('/portal/seats', { token: TOKEN_A });
    expect(res.status).toBe(200);
    const texto = await res.text();
    expect(texto).not.toContain('tA');
    expect(texto).not.toContain('tC');
    expect(texto).not.toContain('ua-c');
    const body = JSON.parse(texto) as { data: { seats: Row[] } };
    expect(body.data.seats).toHaveLength(2);
    expect(body.data.seats[0]).toMatchObject({ current: true, position: 1, linkedin: 'none', label: null });
    expect(body.data.seats[1]).toMatchObject({
      current: false,
      position: 2,
      linkedin: 'active',
      label: 'Fulano de Tal',
      subscription: 'active',
    });
    expect(String(body.data.seats[1]!.ref)).toMatch(/^[0-9a-f]{24}$/);
    // F2.42: cada conta traz o account_id que o cliente usa na API.
    expect(body.data.seats[1]!.account_id).toBe(`acc_${String(body.data.seats[1]!.ref)}`);
    expect(body.data.seats[0]!.account_id).toMatch(/^acc_[0-9a-f]{24}$/);
  });

  it('trocar de assento devolve uma sessao NOVA, que vale para o outro assento', async () => {
    await grupoDeDois();
    const env = baseEnv();
    const lista = (await (
      await req('/portal/seats', { token: TOKEN_A }, env)
    ).json()) as { data: { seats: Row[] } };
    const alvo = lista.data.seats.find((s) => s.current === false)!;

    const res = await req(
      '/portal/switch',
      { method: 'POST', token: TOKEN_A, body: { ref: alvo.ref } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { token: string } };
    expect(body.data.token).toMatch(/^lk_portal_[0-9a-f]{64}$/);
    // O token em claro nunca entra no banco.
    expect(JSON.stringify(db.portal_tokens)).not.toContain(body.data.token);

    // A sessao nova enxerga o OUTRO assento (o que ja tem LinkedIn ativo).
    const status = (await (
      await req('/portal/status', { token: body.data.token }, env)
    ).json()) as { data: Row };
    expect(status.data.linkedin).toBe('active');
  });

  it('ref de assento de OUTRO cliente nao troca nada: 404', async () => {
    await grupoDeDois();
    const refDoOutro = await seatRef('tB');
    const res = await req('/portal/switch', {
      method: 'POST',
      token: TOKEN_A,
      body: { ref: refDoOutro },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'seat_not_found' });
  });

  it('ref do proprio assento: 409, e ref malformada: 400', async () => {
    const propria = await seatRef('tA');
    const r1 = await req('/portal/switch', { method: 'POST', token: TOKEN_A, body: { ref: propria } });
    expect(r1.status).toBe(409);
    const r2 = await req('/portal/switch', { method: 'POST', token: TOKEN_A, body: { ref: 'nao-e-ref' } });
    expect(r2.status).toBe(400);
    const r3 = await req('/portal/switch', {
      method: 'POST',
      token: TOKEN_A,
      body: 'ref=x',
      contentType: 'text/plain',
    });
    expect(r3.status).toBe(415);
  });

  it('assento novo exige assinatura ativa e devolve token de uso unico (so o hash no banco)', async () => {
    for (const b of db.billing_subscriptions!) if (b.tenant_id === 'tA') b.status = 'pending';
    const negado = await req('/portal/seat', { method: 'POST', token: TOKEN_A });
    expect(negado.status).toBe(402);

    for (const b of db.billing_subscriptions!) if (b.tenant_id === 'tA') b.status = 'active';
    const res = await req('/portal/seat', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { seat_token: string } };
    expect(body.data.seat_token).toMatch(/^lk_seat_[0-9a-f]{64}$/);
    const linha = db.portal_tokens!.find((t) => t.kind === 'seat')!;
    expect(linha.tenant_id).toBe('tA');
    expect(linha.status).toBe('active');
    expect(linha.token_hash).toBe(await hashApiKey(body.data.seat_token));
    expect(JSON.stringify(db.portal_tokens)).not.toContain(body.data.seat_token);
  });

  it('sem vaga na conta-mestra nao vende assento novo: 503', async () => {
    const res = await req('/portal/seat', { method: 'POST', token: TOKEN_A }, baseEnv({ SEAT_CAP: '2' }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'sold_out' });
  });

  it('teto de tokens de assento por tenant', async () => {
    const env = baseEnv();
    for (let i = 0; i < 10; i++) {
      const ok = await req('/portal/seat', { method: 'POST', token: TOKEN_A }, env);
      expect(ok.status).toBe(200);
    }
    const excesso = await req('/portal/seat', { method: 'POST', token: TOKEN_A }, env);
    expect(excesso.status).toBe(429);
  });
});

// F2.30: dominio proprio na tela de conexao. O cliente nunca precisa ver a
// marca da origem: o wizard e o MESMO (CNAME + certificado emitido por eles),
// so o host do link muda. Sem a var configurada, nada muda.
describe('portal: dominio proprio da tela de conexao (F2.30)', () => {
  it('com UNIPILE_AUTH_HOST, o link sai no NOSSO dominio, com o mesmo caminho', async () => {
    const res = await req(
      '/portal/connect',
      { method: 'POST', token: TOKEN_A },
      baseEnv({ UNIPILE_AUTH_HOST: 'auth.playbookapi.com.br' }),
    );
    expect(res.status).toBe(200);
    const texto = await res.text();
    expect(texto).not.toContain('wizard.example');
    const body = JSON.parse(texto) as { data: { url: string } };
    expect(body.data.url).toBe('https://auth.playbookapi.com.br/xyz');
  });

  it('aceita a var com esquema colado e ignora valor que nao e host', async () => {
    const comEsquema = await req(
      '/portal/connect',
      { method: 'POST', token: TOKEN_A },
      baseEnv({ UNIPILE_AUTH_HOST: 'https://auth.playbookapi.com.br' }),
    );
    const b1 = (await comEsquema.json()) as { data: { url: string } };
    expect(b1.data.url).toBe('https://auth.playbookapi.com.br/xyz');

    // Valor quebrado NAO derruba a conexao de quem ja pagou: cai no link
    // original, que funciona (falha aberta, com sinal interno).
    const quebrado = await req(
      '/portal/connect',
      { method: 'POST', token: TOKEN_A },
      baseEnv({ UNIPILE_AUTH_HOST: 'nao e host' }),
    );
    const b2 = (await quebrado.json()) as { data: { url: string } };
    expect(b2.data.url).toBe('https://wizard.example/xyz');
  });

  it('sem a var, o link continua como a origem devolveu', async () => {
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A });
    const body = (await res.json()) as { data: { url: string } };
    expect(body.data.url).toBe('https://wizard.example/xyz');
  });
});

// F2.31: correcoes da revisao de seguranca do F2.29. Credencial nao pode
// sobrar viva sem tela que a alcance, e o botao de panico tem que cobrir o
// que o cliente entende por "minha conta": todos os assentos dele.
describe('portal: sessoes com mais de um assento (F2.31)', () => {
  async function grupoDeDois() {
    db.tenants!.push({
      id: 'tC',
      name: 'Cliente A',
      status: 'active',
      contact_email: 'a@example.com',
      group_id: 'tA',
      daily_message_limit: null,
      daily_invitation_limit: null,
      created_at: '2026-09-05T00:00:00.000Z',
    });
    for (const t of db.tenants!) if (t.id === 'tA') t.group_id = 'tA';
    db.billing_subscriptions!.push({ tenant_id: 'tC', status: 'active', asaas_customer_id: 'cus_A' });
    db.portal_tokens!.push({
      id: 'pt-c',
      tenant_id: 'tC',
      token_hash: await hashApiKey(TOKEN_C),
      kind: 'session',
      status: 'active',
      expires_at: FUTURO,
    });
  }

  it('trocar de assento encerra a sessao de origem (nao sobra credencial orfa)', async () => {
    await grupoDeDois();
    const env = baseEnv();
    const lista = (await (
      await req('/portal/seats', { token: TOKEN_A }, env)
    ).json()) as { data: { seats: Row[] } };
    const alvo = lista.data.seats.find((s) => s.current === false)!;

    const troca = await req(
      '/portal/switch',
      { method: 'POST', token: TOKEN_A, body: { ref: alvo.ref } },
      env,
    );
    expect(troca.status).toBe(200);
    const nova = ((await troca.json()) as { data: { token: string } }).data.token;

    // A sessao de origem morreu; a nova vale.
    const velha = await req('/portal/status', { token: TOKEN_A }, env);
    expect(velha.status).toBe(401);
    const atual = await req('/portal/status', { token: nova }, env);
    expect(atual.status).toBe(200);
  });

  it('"sair de todos" derruba as sessoes de TODOS os assentos do cliente', async () => {
    await grupoDeDois();
    const env = baseEnv();
    // A sessao do irmao existe e funciona antes.
    expect((await req('/portal/status', { token: TOKEN_C }, env)).status).toBe(200);

    const saida = await req('/portal/logout', { method: 'POST', token: TOKEN_A, body: { all: true } }, env);
    expect(saida.status).toBe(200);
    expect(await saida.json()).toEqual({ ok: true, data: { all: true } });

    expect((await req('/portal/status', { token: TOKEN_A }, env)).status).toBe(401);
    expect((await req('/portal/status', { token: TOKEN_C }, env)).status).toBe(401);
  });

  it('sair normal (sem all) derruba SO a sessao usada, nunca a do outro assento', async () => {
    await grupoDeDois();
    const env = baseEnv();
    await req('/portal/logout', { method: 'POST', token: TOKEN_A, body: {} }, env);
    expect((await req('/portal/status', { token: TOKEN_A }, env)).status).toBe(401);
    expect((await req('/portal/status', { token: TOKEN_C }, env)).status).toBe(200);
  });
});

// F2.37: a assinatura pelo painel. O que estes testes seguram: o cliente ve o
// que contratou, cancela sozinho, e cancelar NAO corta o acesso que ele ja
// pagou. Se o gateway nao confirmar o cancelamento, nada e marcado: pior que
// nao cancelar e ele achar que cancelou e continuar sendo cobrado.
describe('portal: assinatura e cancelamento (F2.37)', () => {
  const FUTURO_PROXIMO = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();

  beforeEach(() => {
    for (const b of db.billing_subscriptions!) {
      if (b.tenant_id === 'tA') {
        b.payment_method = 'pix_automatic';
        b.asaas_subscription_id = 'sub_A';
        b.asaas_authorization_id = 'auth_A';
        b.access_until = FUTURO_PROXIMO;
      }
    }
  });

  it('mostra o que o cliente contratou, sem nenhum id do gateway', async () => {
    const res = await req('/portal/subscription', { token: TOKEN_A });
    expect(res.status).toBe(200);
    const texto = await res.text();
    expect(texto).not.toContain('sub_A');
    expect(texto).not.toContain('auth_A');
    expect(texto).not.toContain('cus_');
    const body = JSON.parse(texto) as { data: Row };
    expect(body.data).toMatchObject({
      status: 'active',
      price: 67,
      method: 'Pix Automático',
      can_cancel: true,
    });
  });

  it('cancela: desliga a cobranca no gateway, marca o vinculo e MANTEM a conta ativa', async () => {
    const res = await req('/portal/cancel', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Row };
    expect(body.data.status).toBe('canceled');
    expect(body.data.access_until).toBe(FUTURO_PROXIMO);

    expect(cancelSubscription).toHaveBeenCalledWith(expect.anything(), 'sub_A');
    expect(cancelPixAutomaticAuthorization).toHaveBeenCalledWith(expect.anything(), 'auth_A');
    expect(db.billing_subscriptions!.find(b => b.tenant_id === 'tA')!.status).toBe('canceled');
    // O periodo pago vale ate o fim: nada de pausar agora.
    expect(db.connected_accounts!.every(a => a.status !== 'paused')).toBe(true);
  });

  it('gateway sem confirmar o cancelamento: 502 e o vinculo NAO muda', async () => {
    vi.mocked(cancelSubscription).mockResolvedValueOnce(false);
    vi.mocked(cancelPixAutomaticAuthorization).mockResolvedValueOnce(false);
    const res = await req('/portal/cancel', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(502);
    expect(db.billing_subscriptions!.find(b => b.tenant_id === 'tA')!.status).toBe('active');
  });

  it('cancelar de novo e idempotente, e nao chama o gateway outra vez', async () => {
    await req('/portal/cancel', { method: 'POST', token: TOKEN_A });
    vi.mocked(cancelSubscription).mockClear();
    const res = await req('/portal/cancel', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(200);
    expect(cancelSubscription).not.toHaveBeenCalled();
  });

  it('teto por tenant nas tentativas de cancelamento', async () => {
    const env = baseEnv();
    for (let i = 0; i < 10; i++) {
      await req('/portal/cancel', { method: 'POST', token: TOKEN_A }, env);
    }
    const excesso = await req('/portal/cancel', { method: 'POST', token: TOKEN_A }, env);
    expect(excesso.status).toBe(429);
  });

  it('sem sessao nao cancela nada', async () => {
    const res = await req('/portal/cancel', { method: 'POST' });
    expect(res.status).toBe(401);
    expect(db.billing_subscriptions!.find(b => b.tenant_id === 'tA')!.status).toBe('active');
  });
});

// Auditoria 2026-12-17: quem cancela continua com acesso ate o fim do periodo
// pago (termos, item 6). O painel trancava esse cliente: o "Entrar" so mandava
// link para `active`/`overdue` e reconectar o LinkedIn exigia `active`.
describe('portal: cancelado ainda dentro do periodo pago', () => {
  const daqui = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString();
  const cancelarA = (ate: string) => {
    const b = db.billing_subscriptions!.find((x) => x.tenant_id === 'tA')!;
    b.status = 'canceled';
    b.access_until = ate;
  };

  it('recebe o link de acesso pelo "Entrar"', async () => {
    cancelarA(daqui(10));
    const res = await req('/portal/login', { method: 'POST', body: { email: 'a@example.com' } });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
  });

  it('periodo pago vencido: nao recebe link (a conta ja esta encerrada)', async () => {
    cancelarA(daqui(-1));
    await req('/portal/login', { method: 'POST', body: { email: 'a@example.com' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('consegue reconectar o LinkedIn que caiu', async () => {
    cancelarA(daqui(10));
    db.connected_accounts!.push({
      id: 'ca-a', tenant_id: 'tA', unipile_account_id: 'ua-a', provider: 'linkedin',
      status: 'disconnected', created_at: '2026-09-03T00:00:00.000Z',
    });
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(200);
  });

  it('periodo pago vencido: reconectar da 402', async () => {
    cancelarA(daqui(-1));
    const res = await req('/portal/connect', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(402);
    expect(createHostedAuthLink).not.toHaveBeenCalled();
  });
});

describe('portal: cancelar assinatura paga sem id no gateway (auditoria 2026-12-17)', () => {
  it('cartao pago cujo id da assinatura nunca foi gravado: 502, nada muda', async () => {
    const b = db.billing_subscriptions!.find((x) => x.tenant_id === 'tA')!;
    b.status = 'active';
    b.payment_method = 'card';
    b.asaas_subscription_id = null;
    b.asaas_authorization_id = null;
    const res = await req('/portal/cancel', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(502);
    expect(b.status).toBe('active');
  });

  it('checkout que nunca foi pago: cancela aqui mesmo', async () => {
    const b = db.billing_subscriptions!.find((x) => x.tenant_id === 'tA')!;
    b.status = 'pending';
    b.asaas_subscription_id = null;
    b.asaas_authorization_id = null;
    const res = await req('/portal/cancel', { method: 'POST', token: TOKEN_A });
    expect(res.status).toBe(200);
    expect(db.billing_subscriptions!.find((x) => x.tenant_id === 'tA')!.status).toBe('canceled');
  });
});

describe('e-mail de acesso: texto revisado (auditoria 2026-12-17)', () => {
  it('acentuado, com o link por extenso e o aviso de quem nao pediu', async () => {
    await req('/portal/login', { method: 'POST', body: { email: 'a@example.com' } });
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const msg = vi.mocked(sendEmail).mock.calls[0]![1];
    expect(msg.subject).toBe('Seu link de acesso à PlugIn');
    for (const parte of [msg.text, msg.html]) {
      expect(parte).toContain('Este link é pessoal, funciona uma única vez');
      expect(parte).toContain('Se você não pediu este e-mail');
      expect(parte).not.toMatch(/\b(voce|unica|esta ativa|e pessoal)\b/);
    }
    const link = msg.text.match(/https:\/\/\S+#t=lk_plink_[0-9a-f]{64}/)![0];
    expect(msg.html.split(link).length - 1).toBe(2);
  });
});

describe('GET /portal/status: cancelado no periodo pago (auditoria 2026-12-17)', () => {
  it('diz que ainda da direito de uso e ate quando', async () => {
    const ate = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const b = db.billing_subscriptions!.find((x) => x.tenant_id === 'tA')!;
    b.status = 'canceled';
    b.access_until = ate;
    const res = await req('/portal/status', { token: TOKEN_A });
    const body = (await res.json()) as { data: Row };
    expect(body.data).toMatchObject({ subscription: 'canceled', paid_access: true, access_until: ate });
  });
  it('periodo vencido: sem direito de uso', async () => {
    const b = db.billing_subscriptions!.find((x) => x.tenant_id === 'tA')!;
    b.status = 'canceled';
    b.access_until = new Date(Date.now() - 86_400_000).toISOString();
    const res = await req('/portal/status', { token: TOKEN_A });
    const body = (await res.json()) as { data: Row };
    expect(body.data.paid_access).toBe(false);
  });
});

describe('portal: senha do painel (F2.48)', () => {
  const SENHA = 'cavalo-bateria-42';
  const criar = (token: string, body: unknown, env?: Env) =>
    req('/portal/password', { method: 'PUT', token, body }, env);
  const entrar = (email: string, password: unknown, env?: Env) =>
    req('/portal/password-login', { method: 'POST', body: { email, password } }, env);
  const verificar = (id: string, quando = new Date().toISOString()) => {
    db.portal_tokens!.find((x) => x.id === id)!.verified_at = quando;
  };
  beforeEach(() => {
    verificar('pt-a');
    verificar('pt-b');
  });

  it('cria, guarda so o hash e entra com ela; a sessao vale para o proprio tenant', async () => {
    expect((await criar(TOKEN_A, { password: SENHA })).status).toBe(200);
    expect(db.portal_passwords).toHaveLength(1);
    expect(JSON.stringify(db.portal_passwords)).not.toContain(SENHA);

    const res = await entrar(' A@Example.com ', SENHA);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { token: string } };
    const status = await req('/portal/status', { token: data.token });
    expect(((await status.json()) as { data: { name: string } }).data.name).toBe('Cliente A');
  });

  it('senha errada, conta sem senha e e-mail desconhecido: mesma resposta', async () => {
    await criar(TOKEN_A, { password: SENHA });
    const respostas = await Promise.all([
      entrar('a@example.com', 'outra-senha-qualquer'),
      entrar('b@example.com', SENHA),
      entrar('ninguem@example.com', SENHA),
    ]);
    for (const r of respostas) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'invalid_credentials' });
    }
  });

  it('outra conta com o MESMO e-mail tem senha propria e nao abre a da vitima', async () => {
    db.tenants!.find((t) => t.id === 'tB')!.contact_email = 'a@example.com';
    await criar(TOKEN_A, { password: SENHA });
    await criar(TOKEN_B, { password: 'senha-do-atacante-1' });
    const res = await entrar('a@example.com', 'senha-do-atacante-1');
    const { data } = (await res.json()) as { data: { token: string } };
    const status = await req('/portal/status', { token: data.token });
    expect(((await status.json()) as { data: { name: string } }).data.name).toBe('Cliente B');
  });

  it('tentativas esgotadas: nem a senha certa entra, com o mesmo 401', async () => {
    await criar(TOKEN_A, { password: SENHA });
    db.portal_passwords![0]!.failed_count = 50;
    const res = await entrar('a@example.com', SENHA);
    expect(res.status).toBe(401);
  });

  it('teto por e-mail vale igual para e-mail que nao existe', async () => {
    const env = baseEnv();
    let ultimo = 0;
    for (let i = 0; i < 16; i += 1) ultimo = (await entrar('ninguem@example.com', 'x', env)).status;
    expect(ultimo).toBe(429);
  });

  it('assinatura que nunca foi paga ou ja venceu nao entra', async () => {
    await criar(TOKEN_A, { password: SENHA });
    const sub = db.billing_subscriptions!.find((b) => b.tenant_id === 'tA')!;
    sub.status = 'pending';
    expect((await entrar('a@example.com', SENHA)).status).toBe(401);
    Object.assign(sub, { status: 'canceled', access_until: PASSADO });
    expect((await entrar('a@example.com', SENHA)).status).toBe(401);
    sub.access_until = FUTURO;
    expect((await entrar('a@example.com', SENHA)).status).toBe(200);
  });

  it('trocar exige a senha atual e derruba as outras sessoes', async () => {
    await criar(TOKEN_A, { password: SENHA });
    verificar('pt-a', PASSADO);
    const outra = ((await (await entrar('a@example.com', SENHA)).json()) as { data: { token: string } })
      .data.token;
    const sem = await criar(TOKEN_A, { password: 'nova-senha-boa-7' });
    expect([sem.status, await sem.json()]).toEqual([403, { error: 'current_password_required' }]);
    const errada = await criar(TOKEN_A, { password: 'nova-senha-boa-7', current_password: 'errada' });
    expect([errada.status, await errada.json()]).toEqual([403, { error: 'wrong_password' }]);

    const ok = await criar(TOKEN_A, { password: 'nova-senha-boa-7', current_password: SENHA });
    expect(ok.status).toBe(200);
    expect((await req('/portal/status', { token: outra })).status).toBe(401);
    expect((await req('/portal/status', { token: TOKEN_A })).status).toBe(200);
    expect((await req('/portal/status', { token: TOKEN_B })).status).toBe(200);
    expect((await entrar('a@example.com', SENHA)).status).toBe(401);
  });

  it('esqueceu: quem entra pelo link do e-mail cria outra sem a atual, so por 30 minutos', async () => {
    await criar(TOKEN_A, { password: SENHA });
    const link = await linkDoTenant('tA');
    const troca = await req('/portal/session', { method: 'POST', body: { token: link } });
    const { data } = (await troca.json()) as { data: { token: string } };
    const linha = db.portal_tokens!.find((t) => t.verified_at && !String(t.id).startsWith('pt-'))!;

    const recente = linha.verified_at;
    linha.verified_at = new Date(Date.now() - 31 * 60_000).toISOString();
    expect((await criar(data.token, { password: 'nova-senha-boa-7' })).status).toBe(403);
    linha.verified_at = recente;
    expect((await criar(data.token, { password: 'nova-senha-boa-7' })).status).toBe(200);
  });

  it('assentos do mesmo grupo dividem a senha', async () => {
    for (const t of db.tenants!) t.group_id = 'tA';
    await criar(TOKEN_A, { password: SENHA });
    expect((await entrar('b@example.com', SENHA)).status).toBe(200);
  });

  it('sessao sem prova de e-mail nao cria senha (sessao roubada nao vira acesso permanente)', async () => {
    verificar('pt-a', PASSADO);
    const res = await criar(TOKEN_A, { password: SENHA });
    expect([res.status, await res.json()]).toEqual([403, { error: 'email_link_required' }]);
    expect(db.portal_passwords ?? []).toHaveLength(0);
  });

  it('link do e-mail de um assento extra nao mexe na senha do dono do grupo', async () => {
    await criar(TOKEN_A, { password: SENHA });
    for (const t of db.tenants!) t.group_id = 'tA';
    db.tenants!.find((t) => t.id === 'tB')!.created_at = '2026-09-09T00:00:00.000Z';
    const res = await criar(TOKEN_B, { password: 'senha-do-atacante-1' });
    expect([res.status, await res.json()]).toEqual([403, { error: 'current_password_required' }]);
    expect((await entrar('a@example.com', SENHA)).status).toBe(200);
  });

  it('erros de um IP nao trancam o dono em outro', async () => {
    const env = baseEnv();
    await criar(TOKEN_A, { password: SENHA });
    const de = (ip: string, password: string) =>
      req('/portal/password-login', { method: 'POST', ip, body: { email: 'a@example.com', password } }, env);
    for (let i = 0; i < 12; i += 1) await de('6.6.6.6', 'errada-errada');
    expect((await de('6.6.6.6', SENHA)).status).toBe(429);
    expect((await de('7.7.7.7', SENHA)).status).toBe(200);
  });

  it('sessao roubada nao gasta as tentativas de quem provou ser o dono', async () => {
    const env = baseEnv();
    await criar(TOKEN_A, { password: SENHA }, env);
    verificar('pt-a', PASSADO);
    for (let i = 0; i < 11; i += 1) await criar(TOKEN_A, { password: 'nova-senha-boa-7' }, env);
    expect((await criar(TOKEN_A, { password: 'nova-senha-boa-7' }, env)).status).toBe(429);
    verificar('pt-a');
    expect((await criar(TOKEN_A, { password: 'nova-senha-boa-7' }, env)).status).toBe(200);
  });

  it('senha trocada durante o login: a sessao nascida com a antiga morre', async () => {
    await criar(TOKEN_A, { password: SENHA });
    const { supabaseInsert } = await import('../src/lib/supabase');
    const original = vi.mocked(supabaseInsert).getMockImplementation()!;
    vi.mocked(supabaseInsert).mockImplementationOnce(async (env, table, row) => {
      db.portal_passwords![0]!.updated_at = 'trocada';
      return original(env, table, row);
    });
    expect((await entrar('a@example.com', SENHA)).status).toBe(401);
    expect(db.portal_tokens!.at(-1)!.status).toBe('revoked');
  });

  it('recusa senha curta, repetida ou igual ao e-mail', async () => {
    for (const password of ['curta', 'aaaaaaaaaaaa', 'a@example.com', 1234567890, undefined]) {
      const res = await criar(TOKEN_A, { password });
      expect(res.status).toBe(400);
    }
    expect(db.portal_passwords ?? []).toHaveLength(0);
  });

  it('avisa o dono por e-mail, sem a senha', async () => {
    await criar(TOKEN_A, { password: SENHA });
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const msg = vi.mocked(sendEmail).mock.calls[0]![1];
    expect(msg.to).toBe('a@example.com');
    expect(JSON.stringify(msg)).not.toContain(SENHA);
  });
});

// Sessao roubada compra uma conta extra com o e-mail do atacante. A conta entra
// no grupo da vitima, entao o acesso dela por e-mail tem que ser o do dono.
describe('portal: conta extra e do dono do grupo (F2.49)', () => {
  const INVASOR = 'invasor@example.com';
  const GATEWAYS: [string, Partial<Env>][] = [
    ['asaas', { ASAAS_API_KEY: 'asaas-key' }],
    [
      'cakto',
      {
        PAYMENT_PROVIDER: 'cakto',
        CAKTO_WEBHOOK_SECRET: 'segredo-webhook',
        CAKTO_OFFER_ID: 'mensal',
      },
    ],
  ];

  async function comprarExtra(sessao: string, env: Env): Promise<{ extra: Row; token: string }> {
    const seat = await req('/portal/seat', { method: 'POST', token: sessao }, env);
    const { data } = (await seat.json()) as { data: { seat_token: string } };
    const res = await req(
      '/checkout',
      {
        method: 'POST',
        token: sessao,
        body: { name: 'Invasor', email: INVASOR, cpf_cnpj: '529.982.247-25', seat_token: data.seat_token },
      },
      env,
    );
    expect(res.status).toBe(200);
    const corpo = (await res.json()) as { data: { portal: { token: string } } };
    return { extra: db.tenants!.at(-1)!, token: corpo.data.portal.token };
  }

  const pagar = (extra: Row) => {
    db.billing_subscriptions!.find((b) => b.tenant_id === extra.id)!.status = 'active';
  };
  const pedirLink = async (email: string, env: Env) => {
    vi.mocked(sendEmail).mockClear();
    await req('/portal/login', { method: 'POST', body: { email } }, env);
    await new Promise((r) => setTimeout(r, 0));
    return vi.mocked(sendEmail).mock.calls.map((c) => c[1].to);
  };

  it.each(GATEWAYS)('%s: pagar com outro e-mail nao abre o painel do grupo', async (_nome, extraEnv) => {
    const env = baseEnv(extraEnv);
    const { extra, token } = await comprarExtra(TOKEN_A, env);
    expect(extra.group_id).toBe('tA');
    pagar(extra);
    await req('/portal/logout', { method: 'POST', token: TOKEN_A, body: { all: true } }, env);
    expect((await req('/portal/status', { token }, env)).status).toBe(401);

    await enviarBoasVindas(env, String(extra.id));
    expect(vi.mocked(sendEmail).mock.calls.map((c) => c[1].to)).toEqual(['a@example.com']);
    expect(await pedirLink(INVASOR, env)).toEqual([]);
    expect(await pedirLink('a@example.com', env)).toEqual(['a@example.com']);
  });

  it.each(GATEWAYS)('%s: conta extra pendente nao troca o e-mail', async (_nome, extraEnv) => {
    const env = baseEnv(extraEnv);
    const { extra, token } = await comprarExtra(TOKEN_A, env);
    const troca = await req('/portal/email', { method: 'PUT', token, body: { email: INVASOR } }, env);
    expect([troca.status, await troca.json()]).toEqual([409, { error: 'email_locked' }]);
    expect(updateCustomerEmail).not.toHaveBeenCalled();
    expect(extra.contact_email).toBe('a@example.com');
  });

  it('o cadastro no Asaas tambem usa o e-mail do dono', async () => {
    await comprarExtra(TOKEN_A, baseEnv({ ASAAS_API_KEY: 'asaas-key' }));
    expect(vi.mocked(createCustomer).mock.calls[0]![1].email).toBe('a@example.com');
  });

  it('comprada a partir de uma conta extra antiga: vale o e-mail do dono, nao o dela', async () => {
    for (const t of db.tenants!) t.group_id = 'tA';
    db.tenants!.find((t) => t.id === 'tB')!.created_at = '2026-09-09T00:00:00.000Z';
    const { extra } = await comprarExtra(TOKEN_B, baseEnv({ ASAAS_API_KEY: 'asaas-key' }));
    expect(extra.contact_email).toBe('a@example.com');
  });

  it('dono sem e-mail gravado: a venda segue, sem gravar o e-mail digitado', async () => {
    db.tenants!.find((t) => t.id === 'tA')!.contact_email = null;
    const { extra } = await comprarExtra(TOKEN_A, baseEnv({ ASAAS_API_KEY: 'asaas-key' }));
    expect(extra.contact_email).toBeNull();
  });

  it('conta extra que ja existe com e-mail proprio continua entrando por ele', async () => {
    for (const t of db.tenants!) t.group_id = 'tA';
    const env = baseEnv();
    expect(await pedirLink('b@example.com', env)).toEqual(['b@example.com']);
    expect((await req('/portal/status', { token: TOKEN_B }, env)).status).toBe(200);
  });
});
