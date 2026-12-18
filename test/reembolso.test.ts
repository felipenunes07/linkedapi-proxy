import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Env } from '../src/types';
import { memoryKV } from './helpers';
import { hashApiKey } from '../src/lib/hash';

// Reembolso pelo painel nos 7 dias depois da primeira compra (direito de
// arrependimento). Provam: o prazo sai do `paidAt` do pedido na Cakto, nao do
// nosso banco; fora do prazo nao ha reembolso; a ordem e cancelar a
// assinatura e so depois reembolsar (falha no reembolso nao deixa cobranca
// futura); e o acesso acaba na hora.

type Row = Record<string, unknown>;
const db: Record<string, Row[]> = {};

function bate(row: Row, filtros: Record<string, string>): boolean {
  for (const [k, v] of Object.entries(filtros)) {
    if (k === 'select' || k === 'limit' || k === 'order') continue;
    const atual = String(row[k]);
    if (v.startsWith('eq.') && atual !== v.slice(3)) return false;
    if (v.startsWith('neq.') && atual === v.slice(4)) return false;
  }
  return true;
}

vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(async (_e: Env, t: string, f: Record<string, string>) =>
    (db[t] ?? []).filter((r) => bate(r, f)).map((r) => ({ ...r }))),
  supabaseUpdate: vi.fn(async (_e: Env, t: string, f: Record<string, string>, patch: Row) => {
    const rows = (db[t] ?? []).filter((r) => bate(r, f));
    for (const r of rows) Object.assign(r, patch);
    return rows.map((r) => ({ ...r }));
  }),
  supabaseInsert: vi.fn(async () => []),
  supabaseRpc: vi.fn(async () => undefined),
  supabaseRpcSelect: vi.fn(async () => []),
  supabaseDelete: vi.fn(async () => undefined),
}));

import app from '../src/index';

const TOKEN = `lk_portal_${'r'.repeat(64)}`;
const DIA = 24 * 60 * 60 * 1000;
const FUTURO = '2099-01-01T00:00:00.000Z';

// A Cakto de mentira: o que cada pedido diz e o que foi chamado.
let pedido: { status: string; paidAt: string | null };
let cancelaOk: boolean;
let reembolsaOk: boolean;
let chamadas: string[];

function cakto(url: string, init?: RequestInit): Response {
  const caminho = new URL(url).pathname;
  chamadas.push(`${init?.method ?? 'GET'} ${caminho}`);
  const json = (corpo: unknown, status = 200) =>
    new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });
  if (caminho === '/public_api/token/') return json({ access_token: 'tok', expires_in: 36000 });
  if (caminho === '/public_api/orders/ord-1/') return json({ id: 'ord-1', ...pedido });
  if (caminho === '/public_api/subscriptions/sub-1/cancel/') {
    return cancelaOk ? json({ detail: 'ok', status: 'canceled' }) : json({ detail: 'erro' }, 400);
  }
  if (caminho === '/public_api/orders/ord-1/refund/') {
    return reembolsaOk ? json({ detail: 'Reembolso solicitado com sucesso!' }) : json({ detail: 'erro' }, 400);
  }
  if (caminho === '/public_api/subscriptions/sub-1/') return json({ next_payment_date: '2027-01-18' });
  return json({ detail: 'Não encontrado.' }, 404);
}

function env(over: Partial<Env> = {}): Env {
  return {
    ENVIRONMENT: 'test',
    SUPABASE_URL: 'https://fake.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'x',
    RATE_LIMIT: memoryKV(),
    PAYMENT_PROVIDER: 'cakto',
    CAKTO_OFFER_ID: 't3x5hmf',
    CAKTO_WEBHOOK_SECRET: 'w',
    CAKTO_CLIENT_ID: 'cid-reembolso',
    CAKTO_CLIENT_SECRET: 'cs',
    PORTAL_URL: 'https://site.example/painel',
    ...over,
  } as Env;
}

const pedir = (path: string, method = 'GET', e = env()) =>
  app.request(path, { method, headers: { 'X-PORTAL-TOKEN': TOKEN, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined }, e);

beforeEach(async () => {
  for (const k of Object.keys(db)) delete db[k];
  pedido = { status: 'paid', paidAt: new Date(Date.now() - 2 * DIA).toISOString() };
  cancelaOk = true;
  reembolsaOk = true;
  chamadas = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, i) => cakto(String(u), i));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.tenants = [{ id: 'tR', status: 'active', contact_email: 'r@example.com' }];
  db.portal_tokens = [{ id: 'pt', tenant_id: 'tR', token_hash: await hashApiKey(TOKEN), kind: 'session', status: 'active', expires_at: FUTURO }];
  db.billing_subscriptions = [{
    tenant_id: 'tR', status: 'active', provider: 'cakto', payment_method: 'pix_automatic',
    cakto_subscription_id: 'sub-1', cakto_order_id: 'ord-1', access_until: '2027-01-20T00:00:00.000Z',
    created_at: new Date(Date.now() - 2 * DIA).toISOString(), billing_period: 'monthly', plan_price_brl: 67,
  }];
  db.connected_accounts = [{ id: 'ca', tenant_id: 'tR', provider: 'linkedin', status: 'active' }];
});

afterEach(() => vi.restoreAllMocks());

describe('reembolso nos 7 dias da primeira compra', () => {
  it('a tela oferece o reembolso ate 7 dias depois do pagamento', async () => {
    const r = await (await pedir('/portal/subscription')).json() as { data: { refund_until?: string | null } };
    const ate = Date.parse(r.data.refund_until ?? '');
    expect(ate).toBe(Date.parse(pedido.paidAt!) + 7 * DIA);
  });

  it('depois de 7 dias a tela nao oferece, e o pedido de reembolso e recusado sem tocar na Cakto', async () => {
    pedido.paidAt = new Date(Date.now() - 8 * DIA).toISOString();
    const r = await (await pedir('/portal/subscription')).json() as { data: { refund_until?: string | null } };
    expect(r.data.refund_until ?? null).toBeNull();

    const res = await pedir('/portal/refund', 'POST');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'refund_unavailable' });
    expect(chamadas.filter((c) => c.includes('/refund/') || c.includes('/cancel/'))).toEqual([]);
    expect(db.billing_subscriptions![0]!.status).toBe('active');
  });

  it('pedido que nao esta pago (ja reembolsado) nao oferece reembolso', async () => {
    pedido.status = 'refunded';
    const r = await (await pedir('/portal/subscription')).json() as { data: { refund_until?: string | null } };
    expect(r.data.refund_until ?? null).toBeNull();
    expect((await pedir('/portal/refund', 'POST')).status).toBe(409);
  });

  it('dentro do prazo: cancela a assinatura, DEPOIS reembolsa, e o acesso acaba na hora', async () => {
    const res = await pedir('/portal/refund', 'POST');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, data: { status: 'refunded' } });

    const acoes = chamadas.filter((c) => c.startsWith('POST') && !c.includes('/token/'));
    expect(acoes).toEqual(['POST /public_api/subscriptions/sub-1/cancel/', 'POST /public_api/orders/ord-1/refund/']);

    const sub = db.billing_subscriptions![0]!;
    expect(sub.status).toBe('canceled');
    expect(Date.parse(String(sub.access_until))).toBeLessThanOrEqual(Date.now());
    expect(db.connected_accounts![0]!.status).toBe('paused');
  });

  it('se o cancelamento falha na Cakto, nao reembolsa nem muda nada', async () => {
    cancelaOk = false;
    const res = await pedir('/portal/refund', 'POST');
    expect(res.status).toBe(502);
    expect(chamadas.some((c) => c.includes('/refund/'))).toBe(false);
    expect(db.billing_subscriptions![0]!.status).toBe('active');
  });

  it('se o reembolso falha, a assinatura fica cancelada (sem cobranca futura), o acesso pago continua e da para tentar de novo', async () => {
    reembolsaOk = false;
    const res = await pedir('/portal/refund', 'POST');
    expect(res.status).toBe(502);
    const sub = db.billing_subscriptions![0]!;
    expect(sub.status).toBe('canceled');
    expect(sub.access_until).toBe('2027-01-20T00:00:00.000Z');
    expect(db.connected_accounts![0]!.status).toBe('active');

    // Nova tentativa: a assinatura ja esta cancelada, so o reembolso e pedido.
    reembolsaOk = true;
    chamadas = [];
    expect((await pedir('/portal/refund', 'POST')).status).toBe(200);
    expect(chamadas.filter((c) => c.startsWith('POST') && !c.includes('/token/'))).toEqual(['POST /public_api/orders/ord-1/refund/']);
    expect(db.connected_accounts![0]!.status).toBe('paused');
  });

  it('sem credencial da Cakto no Worker nao ha reembolso pelo painel', async () => {
    const semChave = env({ CAKTO_CLIENT_ID: undefined, CAKTO_CLIENT_SECRET: undefined });
    const r = await (await pedir('/portal/subscription', 'GET', semChave)).json() as { data: { refund_until?: string | null } };
    expect(r.data.refund_until ?? null).toBeNull();
    expect((await pedir('/portal/refund', 'POST', semChave)).status).toBe(409);
  });
});
