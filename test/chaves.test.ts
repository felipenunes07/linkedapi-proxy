import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../src/types';
import { memoryKV } from './helpers';
import { hashApiKey } from '../src/lib/hash';

// Varias chaves por conta (F2.47). Ponta a ponta: a chave nasce pelo painel
// (POST /portal/keys) e e usada de verdade no /v1, com o auth real rodando
// sobre um banco em memoria. Provam: nome e validade gravados, so o hash no
// banco, chave vencida e revogada recusadas, revogar uma nao derruba as
// outras, um tenant nunca lista nem revoga chave de outro, e a troca de conta
// por account_id (F2.42) vale para qualquer chave do grupo.
//
// Seed:
//   grupo do cliente A: tA e tA2 (LinkedIn ativo nas duas), sessao do painel em tA
//   cliente B, sozinho: tB (LinkedIn ativo), sessao do painel em tB

type Row = Record<string, unknown>;
const db: Record<string, Row[]> = {};
let seq = 0;

function matches(row: Row, filters: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(filters)) {
    if (key === 'select' || key === 'limit' || key === 'order') continue;
    const atual = String(row[key]);
    if (value.startsWith('eq.')) {
      if (atual !== value.slice(3)) return false;
    } else if (value.startsWith('neq.')) {
      if (atual === value.slice(4)) return false;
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
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      created_at: new Date(Date.UTC(2026, 11, 1, 12, 0, seq)).toISOString(),
      last_used_at: null,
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
  supabaseRpc: vi.fn(async () => undefined),
  supabaseRpcSelect: vi.fn(async () => []),
  supabaseDelete: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/unipile', () => ({
  listChats: vi.fn(
    async () =>
      new Response(JSON.stringify({ items: [], cursor: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  ),
}));

import app from '../src/index';
import { listChats } from '../src/lib/unipile';
import { accountIdPublico } from '../src/lib/contas';

const SESSAO_A = `lk_portal_${'a'.repeat(64)}`;
const SESSAO_B = `lk_portal_${'b'.repeat(64)}`;
const PASSADO = '2001-01-01T00:00:00.000Z';
// Validade de chave tem teto de 5 anos: 30 dias a partir de agora.
const VALIDADE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

let env: Env;

function painel(path: string, opts: { method?: string; sessao: string; body?: unknown }) {
  const headers: Record<string, string> = { 'X-PORTAL-TOKEN': opts.sessao };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return app.request(
    path,
    {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    },
    env,
  );
}

function api(apiKey: string, query = '') {
  return app.request(`/v1/chats${query}`, { headers: { 'X-API-KEY': apiKey } }, env);
}

interface Criada {
  id: string;
  name: string;
  hint: string;
  expires_at: string | null;
  api_key: string;
  expired: boolean;
}

async function criar(sessao: string, body: unknown): Promise<Criada> {
  const res = await painel('/portal/keys', { method: 'POST', sessao, body });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Criada }).data;
}

async function listar(sessao: string) {
  const res = await painel('/portal/keys', { sessao });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { keys: (Omit<Criada, 'api_key'> & Row)[] } }).data.keys;
}

beforeEach(async () => {
  for (const k of Object.keys(db)) delete db[k];
  seq = 0;
  vi.mocked(listChats).mockClear();
  env = {
    ENVIRONMENT: 'test',
    UNIPILE_DSN: 'apiX.unipile.com:0000',
    UNIPILE_MASTER_TOKEN: 'master-token-nunca-vaza',
    SUPABASE_URL: 'https://fake.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-nunca-vaza',
    RATE_LIMIT: memoryKV(),
  } as Env;

  db.tenants = [
    { id: 'tA', name: 'Cliente A', status: 'active', group_id: 'tA', created_at: '2026-09-01T00:00:00.000Z' },
    { id: 'tA2', name: 'Cliente A2', status: 'active', group_id: 'tA', created_at: '2026-09-02T00:00:00.000Z' },
    { id: 'tB', name: 'Cliente B', status: 'active', group_id: null, created_at: '2026-09-01T00:00:00.000Z' },
  ];
  db.portal_tokens = [
    { tenant_id: 'tA', token_hash: await hashApiKey(SESSAO_A), kind: 'session', status: 'active', expires_at: VALIDADE },
    { tenant_id: 'tB', token_hash: await hashApiKey(SESSAO_B), kind: 'session', status: 'active', expires_at: VALIDADE },
  ];
  db.billing_subscriptions = [
    { tenant_id: 'tA', status: 'active' },
    { tenant_id: 'tA2', status: 'active' },
    { tenant_id: 'tB', status: 'active' },
  ];
  db.connected_accounts = [
    { tenant_id: 'tA', unipile_account_id: 'ua-A', provider: 'linkedin', status: 'active', created_at: '2026-09-01T10:00:00.000Z' },
    { tenant_id: 'tA2', unipile_account_id: 'ua-A2', provider: 'linkedin', status: 'active', created_at: '2026-09-02T10:00:00.000Z' },
    { tenant_id: 'tB', unipile_account_id: 'ua-B', provider: 'linkedin', status: 'active', created_at: '2026-09-01T10:00:00.000Z' },
  ];
  db.api_keys = [];
  db.usage_daily = [];
});

describe('POST /portal/keys (criar chave nomeada)', () => {
  it('grava nome, validade e so o hash; o valor completo sai UMA vez', async () => {
    const res = await painel('/portal/keys', {
      method: 'POST',
      sessao: SESSAO_A,
      // tenant_id no corpo e ignorado: a sessao decide a conta.
      body: { name: '  n8n  ', expires_at: VALIDADE, tenant_id: 'tB' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const { data } = (await res.json()) as { data: Criada };
    expect(data.api_key).toMatch(/^lk_live_[0-9a-f]{64}$/);
    expect(data).toMatchObject({ name: 'n8n', expires_at: VALIDADE, expired: false });
    expect(data.hint).toBe(data.api_key.slice(-4));

    const linha = db.api_keys!.find((k) => k.id === data.id)!;
    expect(linha).toMatchObject({ tenant_id: 'tA', name: 'n8n', expires_at: VALIDADE, status: 'active' });
    expect(linha.key_hash).toBe(await hashApiKey(data.api_key));
    expect(JSON.stringify(db.api_keys)).not.toContain(data.api_key);

    // Na lista, nunca mais o valor nem o hash.
    const lista = await listar(SESSAO_A);
    expect(lista).toHaveLength(1);
    expect(JSON.stringify(lista)).not.toContain(data.api_key);
    expect(JSON.stringify(lista)).not.toContain(String(linha.key_hash));
  });

  it('sem validade: nao expira', async () => {
    const chave = await criar(SESSAO_A, { name: 'Claude' });
    expect(chave.expires_at).toBeNull();
    expect((await api(chave.api_key)).status).toBe(200);
  });

  it('criar uma chave nova NAO revoga as que ja existem', async () => {
    const n8n = await criar(SESSAO_A, { name: 'n8n' });
    const crm = await criar(SESSAO_A, { name: 'CRM' });
    expect((await api(n8n.api_key)).status).toBe(200);
    expect((await api(crm.api_key)).status).toBe(200);
    expect((await listar(SESSAO_A)).map((k) => k.name)).toEqual(['n8n', 'CRM']);
  });

  it('recusa nome vazio ou longo e validade no passado, longe demais ou ilegivel', async () => {
    const casos: [unknown, string][] = [
      [{ name: '' }, 'invalid_name'],
      [{ name: 'x'.repeat(61) }, 'invalid_name'],
      [{}, 'invalid_name'],
      [{ name: 'ok', expires_at: PASSADO }, 'invalid_expires_at'],
      [{ name: 'ok', expires_at: '2999-01-01T00:00:00.000Z' }, 'invalid_expires_at'],
      [{ name: 'ok', expires_at: 'amanha' }, 'invalid_expires_at'],
    ];
    for (const [body, erro] of casos) {
      const res = await painel('/portal/keys', { method: 'POST', sessao: SESSAO_A, body });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: erro });
    }
    expect(db.api_keys).toHaveLength(0);
  });

  it('sem LinkedIn conectado: 409; assinatura sem direito: 402', async () => {
    db.connected_accounts = db.connected_accounts!.filter((c) => c.tenant_id !== 'tA');
    let res = await painel('/portal/keys', { method: 'POST', sessao: SESSAO_A, body: { name: 'x' } });
    expect(res.status).toBe(409);
    db.billing_subscriptions![2]!.status = 'overdue';
    res = await painel('/portal/keys', { method: 'POST', sessao: SESSAO_B, body: { name: 'x' } });
    expect(res.status).toBe(402);
    expect(db.api_keys).toHaveLength(0);
  });

  it('teto de chaves ativas por conta: 409 key_limit', async () => {
    for (let i = 0; i < 20; i++) await criar(SESSAO_A, { name: `k${i}` });
    const res = await painel('/portal/keys', { method: 'POST', sessao: SESSAO_A, body: { name: 'a mais' } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'key_limit' });
  });
});

describe('validade e revogacao no /v1', () => {
  it('chave vencida e recusada com 401 e nao toca a origem', async () => {
    const chave = await criar(SESSAO_A, { name: 'temporaria', expires_at: VALIDADE });
    expect((await api(chave.api_key)).status).toBe(200);

    db.api_keys!.find((k) => k.id === chave.id)!.expires_at = PASSADO;
    vi.mocked(listChats).mockClear();
    const res = await api(chave.api_key);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'invalid_api_key' });
    expect(listChats).not.toHaveBeenCalled();

    // A lista marca a vencida, para o cliente entender o 401.
    const [vencida] = await listar(SESSAO_A);
    expect(vencida).toMatchObject({ id: chave.id, expired: true });
  });

  it('revogar uma chave derruba so ela; as outras seguem valendo', async () => {
    const n8n = await criar(SESSAO_A, { name: 'n8n' });
    const claude = await criar(SESSAO_A, { name: 'Claude' });

    const res = await painel(`/portal/keys/${n8n.id}`, { method: 'DELETE', sessao: SESSAO_A });
    expect(res.status).toBe(200);
    const linha = db.api_keys!.find((k) => k.id === n8n.id)!;
    expect(linha.status).toBe('revoked');
    expect(typeof linha.revoked_at).toBe('string');

    expect((await api(n8n.api_key)).status).toBe(401);
    expect((await api(claude.api_key)).status).toBe(200);
    expect((await listar(SESSAO_A)).map((k) => k.name)).toEqual(['Claude']);

    // Revogar de novo: ja nao existe para o cliente.
    const outra = await painel(`/portal/keys/${n8n.id}`, { method: 'DELETE', sessao: SESSAO_A });
    expect(outra.status).toBe(404);
  });

  it('revogar funciona mesmo com a assinatura em atraso (chave vazada se corta sempre)', async () => {
    const chave = await criar(SESSAO_A, { name: 'n8n' });
    db.billing_subscriptions![0]!.status = 'overdue';
    const res = await painel(`/portal/keys/${chave.id}`, { method: 'DELETE', sessao: SESSAO_A });
    expect(res.status).toBe(200);
  });

  it('a rotacao pela API herda nome e validade da chave usada', async () => {
    const chave = await criar(SESSAO_A, { name: 'CRM', expires_at: VALIDADE });
    const res = await app.request(
      '/v1/keys/rotate',
      { method: 'POST', headers: { 'X-API-KEY': chave.api_key } },
      env,
    );
    expect(res.status).toBe(200);
    const nova = ((await res.json()) as { data: { api_key: string } }).data.api_key;
    expect((await api(chave.api_key)).status).toBe(401);
    expect((await api(nova)).status).toBe(200);
    const [lista] = await listar(SESSAO_A);
    expect(lista).toMatchObject({ name: 'CRM', expires_at: VALIDADE, hint: nova.slice(-4) });
  });
});

describe('isolamento entre tenants', () => {
  it('B nao ve nem revoga a chave de A (404, a chave de A segue valendo)', async () => {
    const deA = await criar(SESSAO_A, { name: 'n8n' });
    await criar(SESSAO_B, { name: 'do B' });

    expect((await listar(SESSAO_B)).map((k) => k.name)).toEqual(['do B']);
    const res = await painel(`/portal/keys/${deA.id}`, { method: 'DELETE', sessao: SESSAO_B });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'key_not_found' });
    expect(db.api_keys!.find((k) => k.id === deA.id)!.status).toBe('active');
    expect((await api(deA.api_key)).status).toBe(200);
  });

  it('id que nao e uuid: 404 sem consultar nada', async () => {
    const res = await painel('/portal/keys/k-qualquer', { method: 'DELETE', sessao: SESSAO_A });
    expect(res.status).toBe(404);
  });

  it('chave nomeada de A nao age na conta de B, nem com o account_id de B', async () => {
    const deA = await criar(SESSAO_A, { name: 'n8n' });
    const res = await api(deA.api_key, `?account_id=${await accountIdPublico('tB')}`);
    expect(res.status).toBe(404);
    expect(listChats).not.toHaveBeenCalled();
  });
});

describe('troca de conta por account_id (F2.42) com qualquer chave do grupo', () => {
  it('cada chave nomeada de A age em A2 do grupo; revogar uma nao afeta a outra', async () => {
    const n8n = await criar(SESSAO_A, { name: 'n8n', expires_at: VALIDADE });
    const claude = await criar(SESSAO_A, { name: 'Claude' });
    const query = `?account_id=${await accountIdPublico('tA2')}`;

    for (const chave of [n8n, claude]) {
      vi.mocked(listChats).mockClear();
      expect((await api(chave.api_key, query)).status).toBe(200);
      expect(vi.mocked(listChats).mock.calls[0]?.[1]).toBe('ua-A2');
    }

    await painel(`/portal/keys/${n8n.id}`, { method: 'DELETE', sessao: SESSAO_A });
    expect((await api(n8n.api_key, query)).status).toBe(401);
    expect((await api(claude.api_key, query)).status).toBe(200);
  });
});

describe('GET /portal/status com varias chaves', () => {
  it('has_key so conta chave que autentica agora (ativa e no prazo)', async () => {
    const hasKey = async () =>
      ((await (await painel('/portal/status', { sessao: SESSAO_A })).json()) as {
        data: { has_key: boolean };
      }).data.has_key;
    expect(await hasKey()).toBe(false);
    const chave = await criar(SESSAO_A, { name: 'n8n' });
    expect(await hasKey()).toBe(true);
    db.api_keys!.find((k) => k.id === chave.id)!.expires_at = PASSADO;
    expect(await hasKey()).toBe(false);
  });
});
