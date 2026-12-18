import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import type { Env } from '../src/types';

// Cakto como segundo gateway. Provam: a assinatura HMAC do webhook (doc
// oficial, conceitos/webhooks), o tenant resolvido so pelo que NOS gravamos
// (callback do link, assinatura), e a PARIDADE: o mesmo caso de cobranca leva
// ao mesmo estado de acesso no Asaas e na Cakto.

const CAKTO_SECRET = 'b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37';
const ASAAS_TOKEN = 'token-do-asaas';

interface BillingRow {
  tenant_id: string;
  provider?: string;
  status: string;
  payment_method?: string | null;
  asaas_subscription_id?: string | null;
  asaas_customer_id?: string | null;
  cakto_ref?: string | null;
  cakto_subscription_id?: string | null;
  cakto_order_id?: string | null;
  cakto_offer_id?: string | null;
  access_until?: string | null;
  grace_until?: string | null;
}
interface AccountRow {
  id: string;
  tenant_id: string;
  status: string;
}

const db: { billing: BillingRow[]; accounts: AccountRow[]; tenants: Record<string, object> } = {
  billing: [],
  accounts: [],
  tenants: {},
};

function matches(row: Record<string, unknown>, filters: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(filters)) {
    if (key === 'select' || key === 'limit' || key === 'order') continue;
    if (value === 'is.null') {
      if (row[key] !== null && row[key] !== undefined) return false;
    } else if (value.startsWith('eq.')) {
      if (String(row[key]) !== value.slice(3)) return false;
    } else if (value.startsWith('neq.')) {
      if (String(row[key]) === value.slice(4)) return false;
    } else if (value.startsWith('in.(')) {
      if (!value.slice(4, -1).split(',').includes(String(row[key]))) return false;
    } else if (value.startsWith('lt.')) {
      // Datas ISO em UTC comparam como texto.
      if (typeof row[key] !== 'string' || !((row[key] as string) < value.slice(3))) return false;
    } else {
      return false;
    }
  }
  return true;
}

function tabela(table: string): Record<string, unknown>[] {
  if (table === 'billing_subscriptions') return db.billing as never;
  if (table === 'connected_accounts') return db.accounts as never;
  return [];
}

vi.mock('../src/lib/supabase', () => ({
  supabaseRpcSelect: vi.fn(async (_env: Env, fn: string, args: Record<string, unknown>) => {
    if (fn !== 'reserve_cakto_checkout') throw Error('unexpected RPC');
    if (args.p_return) {
      const original = db.billing.find(row => row.tenant_id === args.p_tenant && row.status === 'canceled');
      if (!original) return [];
      const row = original as BillingRow & {return_ref?: string; return_offer_id?: string};
      row.return_ref ??= String(args.p_ref);
      row.return_offer_id ??= String(args.p_offer);
      Object.assign(row, {return_price_brl: args.p_price});
      return [{reserved: true, checkout_ref: row.return_ref, offer_id: row.return_offer_id}];
    }
    if ((args.p_master_ids as string[]).length >= Number(args.p_cap)) return [{ reserved: false }];
    db.billing.push({ tenant_id: String(args.p_tenant), provider: 'cakto', status: 'pending', created_at: new Date().toISOString(),
      cakto_ref: String(args.p_ref), cakto_offer_id: args.p_offer, billing_period: args.p_period,
      plan_price_brl: args.p_price } as BillingRow);
    return [{ reserved: true }];
  }),
  supabaseSelect: vi.fn(async (_env: Env, table: string, filters: Record<string, string>) => {
    if (table === 'tenants') {
      const id = filters.id?.replace(/^eq\./, '');
      return id && db.tenants[id] ? [{ id }] : [];
    }
    return tabela(table).filter((r) => matches(r, filters));
  }),
  supabaseUpdate: vi.fn(
    async (_env: Env, table: string, filters: Record<string, string>, patch: object) => {
      const rows = tabela(table).filter((r) => matches(r, filters));
      for (const r of rows) Object.assign(r, patch);
      return rows;
    },
  ),
  supabaseInsert: vi.fn(async (_env: Env, table: string, row: Record<string, unknown>) => {
    if (table === 'tenants') {
      const id = `t-novo-${Object.keys(db.tenants).length}`;
      db.tenants[id] = row;
      return [{ id }];
    }
    if (table === 'billing_subscriptions') {
      db.billing.push(row as unknown as BillingRow);
      return [row];
    }
    return [row];
  }),
  supabaseDelete: vi.fn(async () => []),
}));

vi.mock('../src/lib/portal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/portal')>()),
  enviarBoasVindas: vi.fn(async () => {}),
  createPortalToken: vi.fn(async () => ({ token: 'lk_portal_x', expiresAt: '2026-12-31T00:00:00Z' })),
  seatsInUse: vi.fn(async () => 0),
  portalUrl: vi.fn(() => 'https://site.example/painel'),
  // Assento adicional: por padrao nenhum token vale; o teste do assento liga.
  lerSeatToken: vi.fn(async () => null),
  consumirSeatToken: vi.fn(async () => false),
  resolvePortalToken: vi.fn(async () => ({ motivo: 'invalid' })),
  garantirGrupo: vi.fn(async () => {}),
}));

vi.mock('../src/lib/asaas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/asaas')>()),
  getPayment: vi.fn(async () => null),
  listPayments: vi.fn(async () => null),
  enableCustomerNotifications: vi.fn(async () => true),
  cancelSubscription: vi.fn(async () => true),
  getSubscription: vi.fn(async () => ({ nextDueDate: '2027-01-10', billingType: 'PIX', status: 'ACTIVE' })),
}));

import app from '../src/index';
import { memoryKV } from './helpers';
import {
  enviarBoasVindas,
  lerSeatToken,
  consumirSeatToken,
  resolvePortalToken,
  garantirGrupo,
} from '../src/lib/portal';
import { cancelSubscription } from '../src/lib/asaas';
import { provedorDeVenda, provedorDoVinculo } from '../src/lib/pagamentos';
import { pausarAcessosVencidos } from '../src/lib/limpeza';

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    ENVIRONMENT: 'test',
    UNIPILE_DSN: 'apiX.unipile.com:0000',
    UNIPILE_MASTER_TOKEN: 'master-token-nunca-vaza',
    SUPABASE_URL: 'https://fake.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-nunca-vaza',
    RATE_LIMIT: memoryKV(),
    ASAAS_HOOK_TOKEN: ASAAS_TOKEN,
    CAKTO_WEBHOOK_SECRET: CAKTO_SECRET,
    CAKTO_CLIENT_ID: 'cid',
    CAKTO_CLIENT_SECRET: 'csecret',
    CAKTO_OFFER_ID: 'a8BcHrY',
    ...overrides,
  } as Env;
}

function assinar(corpo: string, ts: number, secret = CAKTO_SECRET): string {
  return `v1=${createHmac('sha256', secret).update(`${ts}.`).update(corpo).digest('hex')}`;
}

function postCakto(
  payload: unknown,
  opts: { ts?: number; assinatura?: string; env?: Env } = {},
) {
  const corpo = JSON.stringify(payload);
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  return app.request(
    '/hooks/cakto',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-cakto-timestamp': String(ts),
        'x-cakto-signature': opts.assinatura ?? assinar(corpo, ts),
      },
      body: corpo,
    },
    opts.env ?? baseEnv(),
  );
}

function postAsaas(payload: unknown) {
  return app.request(
    '/hooks/billing',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'asaas-access-token': ASAAS_TOKEN },
      body: JSON.stringify(payload),
    },
    baseEnv(),
  );
}

// Envelope da Cakto (doc: { secret, event, data }) com o pedido no formato da
// tabela de campos do guia de webhooks.
function eventoCakto(event: string, data: Record<string, unknown>) {
  return { secret: CAKTO_SECRET, event, data: { id: `ord_${event}`, ...data } };
}

// Payload (a) do guia de webhooks da Cakto, verbatim
// (https://docs.cakto.com.br/conceitos/webhooks.md).
const PURCHASE_APPROVED_DA_DOC = {
  secret: 'b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37',
  event: 'purchase_approved',
  data: {
    id: 'b3df956e-1998-4322-b091-ac0c54f7b4ba',
    refId: '4852F91',
    status: 'paid',
    offer_type: 'main',
    checkoutUrl: 'https://pay.cakto.com.br/a8BcHrY?callback=8f31c9e7',
    callback: '8f31c9e7',
    baseAmount: 5.0,
    amount: 5.0,
    currency: 'BRL',
    fees: 6.62,
    discount: '0.00',
    installments: 1,
    paymentMethod: 'credit_card',
    paymentMethodName: 'Cartão de Crédito',
    customer: {
      id: 481920,
      name: 'John Doe',
      email: 'john.doe@example.com',
      phone: '5534999999999',
      phoneCountry: 'BR',
      birthDate: null,
      docType: 'cpf',
      docNumber: '12345678909',
    },
    product: {
      id: 'cd287b31-d4b7-4e94-858a-96e05ce2f4a2',
      short_id: '42bruPi',
      name: 'Produto Teste',
      type: 'unique',
      supportEmail: 'suporte@example.com',
      invoiceDescription: '',
    },
    offer: { id: 'a8BcHrY', image: null, name: 'Special Offer', price: 5.0, currency: 'BRL' },
    commissions: [
      { user: 'producer@example.com', type: 'producer', percentage: 100.0, totalAmount: 2.36 },
    ],
    subscription: null,
    createdAt: '2025-11-06T16:01:53.935243-03:00',
    paidAt: '2025-11-06T16:01:55.741948-03:00',
    card: { holderName: 'John Doe', lastDigits: '4242', brand: 'visa' },
  },
};

beforeEach(() => {
  db.billing = [];
  db.accounts = [];
  db.tenants = {};
  vi.mocked(enviarBoasVindas).mockClear();
  vi.unstubAllGlobals();
});

describe('POST /hooks/cakto: autenticacao', () => {
  beforeEach(() => {
    db.tenants.t1 = {};
    db.billing = [{ tenant_id: 't1', provider: 'cakto', status: 'pending', cakto_ref: '8f31c9e7' }];
  });

  it('sem CAKTO_WEBHOOK_SECRET configurado responde 500 e nao processa nada', async () => {
    const res = await postCakto(PURCHASE_APPROVED_DA_DOC, {
      env: baseEnv({ CAKTO_WEBHOOK_SECRET: undefined }),
    });
    expect(res.status).toBe(500);
    expect(db.billing[0]!.status).toBe('pending');
  });

  it('assinatura feita com outro secret: 401, nada muda', async () => {
    const corpo = JSON.stringify(PURCHASE_APPROVED_DA_DOC);
    const ts = Math.floor(Date.now() / 1000);
    const res = await postCakto(PURCHASE_APPROVED_DA_DOC, {
      ts,
      assinatura: assinar(corpo, ts, 'outro-secret'),
    });
    expect(res.status).toBe(401);
    expect(db.billing[0]!.status).toBe('pending');
  });

  it('o secret no corpo nao basta: sem o header de assinatura e 401', async () => {
    const res = await postCakto(PURCHASE_APPROVED_DA_DOC, { assinatura: '' });
    expect(res.status).toBe(401);
  });

  it('timestamp com mais de 5 minutos (reenvio capturado): 401', async () => {
    const res = await postCakto(PURCHASE_APPROVED_DA_DOC, {
      ts: Math.floor(Date.now() / 1000) - 301,
    });
    expect(res.status).toBe(401);
    expect(db.billing[0]!.status).toBe('pending');
  });

  it('header com varias versoes (v1=...,v2=...) aceita a v1 valida', async () => {
    const corpo = JSON.stringify(PURCHASE_APPROVED_DA_DOC);
    const ts = Math.floor(Date.now() / 1000);
    const res = await postCakto(PURCHASE_APPROVED_DA_DOC, {
      ts,
      assinatura: `${assinar(corpo, ts)},v2=coisa-futura`,
    });
    expect(res.status).toBe(200);
    expect(db.billing[0]!.status).toBe('active');
  });
});

describe('POST /hooks/cakto: resolucao do tenant', () => {
  beforeEach(() => {
    db.tenants.t1 = {};
    db.billing = [{ tenant_id: 't1', provider: 'cakto', status: 'pending', cakto_ref: '8f31c9e7' }];
  });

  it('payload da doc (purchase_approved): ativa pelo callback, grava pedido e metodo, manda boas-vindas', async () => {
    const res = await postCakto(PURCHASE_APPROVED_DA_DOC);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const linha = db.billing[0]!;
    expect(linha.status).toBe('active');
    expect(linha.cakto_order_id).toBe('b3df956e-1998-4322-b091-ac0c54f7b4ba');
    expect(linha.payment_method).toBe('card');
    // paidAt 2025-11-06 + um mes.
    expect(linha.access_until).toBe('2025-12-06T19:01:55.741Z');
    await vi.waitFor(() => expect(enviarBoasVindas).toHaveBeenCalledWith(expect.anything(), 't1'));
  });

  it('Pix Automatico e Pix comum viram os metodos que o painel ja conhece', async () => {
    await postCakto(
      eventoCakto('purchase_approved', { callback: '8f31c9e7', paymentMethod: 'pix_auto' }),
    );
    expect(db.billing[0]!.payment_method).toBe('pix_automatic');
  });

  it('1a cobranca de assinatura grava o id da assinatura; a renovacao (sem callback) acha por ele', async () => {
    await postCakto(
      eventoCakto('purchase_approved', {
        callback: '8f31c9e7',
        paymentMethod: 'pix',
        subscription: { id: 'csub_1', status: 'active' },
      }),
    );
    expect(db.billing[0]!.cakto_subscription_id).toBe('csub_1');

    db.billing[0]!.status = 'overdue';
    const res = await postCakto(
      eventoCakto('subscription_renewed', {
        id: 'ord_mes2',
        paymentMethod: 'pix',
        subscription: { id: 'csub_1', status: 'active' },
      }),
    );
    expect(res.status).toBe(200);
    expect(db.billing[0]!.status).toBe('active');
  });

  it('callback que nao e nosso (outra venda da conta Cakto): 200 ignorado, nada muda', async () => {
    const res = await postCakto(eventoCakto('purchase_approved', { callback: 'de-outra-venda' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(db.billing[0]!.status).toBe('pending');
  });

  it('assinatura ja gravada e outra no evento: conflito, nunca troca silenciosa', async () => {
    db.billing[0]!.cakto_subscription_id = 'csub_1';
    const res = await postCakto(
      eventoCakto('purchase_approved', {
        callback: '8f31c9e7',
        subscription: { id: 'csub_outra' },
      }),
    );
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(db.billing[0]!.cakto_subscription_id).toBe('csub_1');
    expect(db.billing[0]!.status).toBe('pending');
  });

  it('webhook V2 (data como lista) processa cada pedido', async () => {
    const res = await postCakto({
      secret: CAKTO_SECRET,
      event: 'purchase_approved',
      data: [{ id: 'ord_v2', callback: '8f31c9e7', paymentMethod: 'pix' }],
    });
    expect(res.status).toBe(200);
    expect(db.billing[0]!.status).toBe('active');
  });

  it.each(['pix_gerado', 'pix_expirado', 'refund_requested'])(
    '%s nao muda o acesso (ainda ha tentativa ou pedido em aberto)',
    async (evento) => {
      db.billing[0]!.status = 'active';
      const res = await postCakto(eventoCakto(evento, { callback: '8f31c9e7' }));
      expect(res.status).toBe(200);
      expect(db.billing[0]!.status).toBe('active');
    },
  );

  it('corpo que nao e JSON (mas assinado): 400', async () => {
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.request(
      '/hooks/cakto',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-cakto-timestamp': String(ts),
          'x-cakto-signature': assinar('nao-json', ts),
        },
        body: 'nao-json',
      },
      baseEnv(),
    );
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Paridade: o mesmo caso de cobranca, contado por cada gateway no idioma dele,
// deixa o tenant no MESMO estado. Os valores esperados sao literais: se um dos
// lados mudar de regra, este teste quebra.
// ---------------------------------------------------------------------------

type Estado = { assinatura: string; conta: string; acessoAte: string | null };

interface Caso {
  nome: string;
  antes: { assinatura: string; conta: string; acessoAte?: string };
  // Relogio fixo, para os casos em que o efeito grava "agora".
  agora?: string;
  asaas: unknown;
  cakto: unknown;
  depois: Estado;
  depoisCakto?: Partial<Estado>;
}

const VENCIMENTO = '2026-12-10';
const ACESSO_PAGO = '2027-01-12T00:00:00.000Z';

const CASOS: Caso[] = [
  {
    nome: 'pago libera (1a cobranca)',
    depoisCakto: { acessoAte: '2027-01-10T00:00:00.000Z' },
    antes: { assinatura: 'pending', conta: 'paused' },
    asaas: { event: 'PAYMENT_CONFIRMED', payment: { subscription: 'sub_1', dueDate: VENCIMENTO } },
    cakto: eventoCakto('purchase_approved', { callback: 'ref_1', due_date: VENCIMENTO }),
    depois: { assinatura: 'active', conta: 'active', acessoAte: ACESSO_PAGO },
  },
  {
    nome: 'renovacao paga mantem liberado',
    depoisCakto: { acessoAte: '2027-01-10T00:00:00.000Z' },
    antes: { assinatura: 'active', conta: 'active' },
    asaas: { event: 'PAYMENT_RECEIVED', payment: { subscription: 'sub_1', dueDate: VENCIMENTO, billingType: 'PIX' } },
    cakto: eventoCakto('subscription_renewed', {
      subscription: { id: 'csub_1' },
      due_date: VENCIMENTO,
    }),
    depois: { assinatura: 'active', conta: 'active', acessoAte: ACESSO_PAGO },
  },
  {
    nome: 'atrasado pausa a conta (nunca apaga)',
    depoisCakto: { conta: 'active' },
    antes: { assinatura: 'active', conta: 'active' },
    asaas: { event: 'PAYMENT_OVERDUE', payment: { subscription: 'sub_1' } },
    cakto: eventoCakto('subscription_late', { subscription: { id: 'csub_1' } }),
    depois: { assinatura: 'overdue', conta: 'paused', acessoAte: null },
  },
  {
    nome: 'atraso pago despausa',
    depoisCakto: { acessoAte: '2027-01-10T00:00:00.000Z' },
    antes: { assinatura: 'overdue', conta: 'paused' },
    asaas: { event: 'PAYMENT_CONFIRMED', payment: { subscription: 'sub_1', dueDate: VENCIMENTO } },
    cakto: eventoCakto('subscription_late_recovered', {
      subscription: { id: 'csub_1' },
      due_date: VENCIMENTO,
    }),
    depois: { assinatura: 'active', conta: 'active', acessoAte: ACESSO_PAGO },
  },
  {
    nome: 'contestacao (chargeback) pausa como atraso',
    antes: { assinatura: 'active', conta: 'active' },
    asaas: { event: 'PAYMENT_CHARGEBACK_REQUESTED', payment: { subscription: 'sub_1' } },
    cakto: eventoCakto('chargeback', { subscription: { id: 'csub_1' } }),
    depois: { assinatura: 'overdue', conta: 'paused', acessoAte: null },
  },
  {
    // Decisao do Felipe em 2026-12-15: o dinheiro voltou, a conta pausa.
    nome: 'reembolso pausa como a contestacao',
    antes: { assinatura: 'active', conta: 'active' },
    asaas: { event: 'PAYMENT_REFUNDED', payment: { subscription: 'sub_1' } },
    cakto: eventoCakto('refund', { subscription: { id: 'csub_1' } }),
    depois: { assinatura: 'overdue', conta: 'paused', acessoAte: null },
  },
  {
    nome: 'cancelado para de renovar e bloqueia no fim do periodo pago',
    antes: { assinatura: 'active', conta: 'active' },
    asaas: { event: 'SUBSCRIPTION_DELETED', subscription: { id: 'sub_1' } },
    cakto: eventoCakto('subscription_canceled', { subscription: { id: 'csub_1' } }),
    depois: { assinatura: 'canceled', conta: 'active', acessoAte: null },
  },
  // Regras da auditoria de 2026-12-17 (B2, B11), que valem nos dois gateways.
  {
    nome: 'pagamento reentregue depois do cancelamento nao reativa',
    antes: { assinatura: 'canceled', conta: 'active', acessoAte: ACESSO_PAGO },
    asaas: { event: 'PAYMENT_CONFIRMED', payment: { subscription: 'sub_1', dueDate: '2027-01-10' } },
    cakto: eventoCakto('subscription_renewed', {
      subscription: { id: 'csub_1' },
      due_date: '2027-01-10',
    }),
    depois: { assinatura: 'canceled', conta: 'active', acessoAte: ACESSO_PAGO },
  },
  {
    nome: 'atraso velho depois do cancelamento nao corta o periodo pago',
    antes: { assinatura: 'canceled', conta: 'active', acessoAte: ACESSO_PAGO },
    asaas: { event: 'PAYMENT_OVERDUE', payment: { subscription: 'sub_1' } },
    cakto: eventoCakto('subscription_late', { subscription: { id: 'csub_1' } }),
    depois: { assinatura: 'canceled', conta: 'active', acessoAte: ACESSO_PAGO },
  },
  {
    nome: 'estorno depois do cancelamento encerra o acesso na hora',
    antes: { assinatura: 'canceled', conta: 'active', acessoAte: ACESSO_PAGO },
    agora: '2026-12-20T12:00:00.000Z',
    asaas: { event: 'PAYMENT_REFUNDED', payment: { subscription: 'sub_1' } },
    cakto: eventoCakto('refund', { subscription: { id: 'csub_1' } }),
    depois: { assinatura: 'canceled', conta: 'paused', acessoAte: '2026-12-20T12:00:00.000Z' },
  },
  {
    nome: 'confirmacao velha reentregue nao encurta o acesso',
    antes: { assinatura: 'active', conta: 'active', acessoAte: '2027-03-12T00:00:00.000Z' },
    asaas: { event: 'PAYMENT_CONFIRMED', payment: { subscription: 'sub_1', dueDate: VENCIMENTO } },
    cakto: eventoCakto('subscription_renewed', {
      subscription: { id: 'csub_1' },
      due_date: VENCIMENTO,
    }),
    depois: { assinatura: 'active', conta: 'active', acessoAte: '2027-03-12T00:00:00.000Z' },
  },
];

function prepara(provedor: 'asaas' | 'cakto', antes: Caso['antes']) {
  db.tenants.t1 = {};
  db.accounts = [{ id: 'ca1', tenant_id: 't1', status: antes.conta }];
  db.billing = [
    provedor === 'asaas'
      ? { tenant_id: 't1', provider: 'asaas', status: antes.assinatura, asaas_subscription_id: 'sub_1' }
      : {
          tenant_id: 't1',
          provider: 'cakto',
          status: antes.assinatura,
          cakto_ref: 'ref_1',
          cakto_subscription_id: antes.assinatura === 'pending' ? null : 'csub_1',
        },
  ];
  if (antes.acessoAte) db.billing[0]!.access_until = antes.acessoAte;
}

async function comRelogio<T>(agora: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  if (!agora) return fn();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(agora));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

function estado(): Estado {
  return {
    assinatura: db.billing[0]!.status,
    conta: db.accounts[0]!.status,
    acessoAte: db.billing[0]!.access_until ?? null,
  };
}

it('abre cinco dias no primeiro atraso, preserva o prazo na reentrega e limpa ao pagar', async () => {
  prepara('cakto', { assinatura: 'active', conta: 'active' });
  const pedido = { subscription: { id: 'csub_1' } };
  for (const [hora, evento] of [
    ['2027-01-01T03:00:00Z', 'subscription_renewal_refused'],
    ['2027-01-02T03:00:00Z', 'subscription_late'],
  ] as const) {
    await comRelogio(hora, () => postCakto(eventoCakto(evento, pedido), { ts: Date.parse(hora) / 1000 }));
    expect(db.billing[0]?.grace_until).toBe('2027-01-06T03:00:00.000Z');
    expect(db.accounts[0]?.status).toBe('active');
  }
  await postCakto(eventoCakto('subscription_late_recovered', pedido));
  expect(db.billing[0]?.grace_until).toBeNull();
  expect(db.billing[0]?.status).toBe('active');
});

describe.each(CASOS)('paridade Asaas x Cakto: $nome', (caso) => {
  it('Asaas', async () => {
    prepara('asaas', caso.antes);
    expect((await comRelogio(caso.agora, () => postAsaas(caso.asaas))).status).toBe(200);
    expect(estado()).toEqual(caso.depois);
  });

  it('Cakto', async () => {
    prepara('cakto', caso.antes);
    const ts = caso.agora ? Math.floor(Date.parse(caso.agora) / 1000) : undefined;
    expect((await comRelogio(caso.agora, () => postCakto(caso.cakto, { ts }))).status).toBe(200);
    expect(estado()).toEqual({ ...caso.depois, ...caso.depoisCakto });
  });
});

// Cancelado bloqueia, mas so no fim do periodo pago: ate access_until a conta
// serve; vencido, a faxina de hora em hora pausa. Mesmo caminho nos dois.
describe.each([
  ['Asaas', 'asaas' as const, { event: 'SUBSCRIPTION_DELETED', subscription: { id: 'sub_1' } }],
  ['Cakto', 'cakto' as const, eventoCakto('subscription_canceled', { subscription: { id: 'csub_1' } })],
])('paridade: cancelado bloqueia no fim do periodo pago (%s)', (_nome, provedor, evento) => {
  it('serve ate access_until e pausa quando ele vence', async () => {
    prepara(provedor, { assinatura: 'active', conta: 'active' });
    db.billing[0]!.access_until = '2027-01-12T00:00:00.000Z';
    const res = provedor === 'asaas' ? await postAsaas(evento) : await postCakto(evento);
    expect(res.status).toBe(200);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2027-01-11T00:00:00Z'));
      await pausarAcessosVencidos(baseEnv());
      expect(estado()).toEqual({
        assinatura: 'canceled',
        conta: 'active',
        acessoAte: '2027-01-12T00:00:00.000Z',
      });

      vi.setSystemTime(new Date('2027-01-13T00:00:00Z'));
      await pausarAcessosVencidos(baseEnv());
      expect(estado()).toEqual({
        assinatura: 'canceled',
        conta: 'paused',
        acessoAte: '2027-01-12T00:00:00.000Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cakto: assinatura revelada antes do pagamento', () => {
  it('subscription_created grava o id da assinatura sem mexer no acesso', async () => {
    prepara('cakto', { assinatura: 'pending', conta: 'paused' });
    const res = await postCakto(
      eventoCakto('subscription_created', { callback: 'ref_1', subscription: { id: 'csub_9' } }),
    );
    expect(res.status).toBe(200);
    expect(db.billing[0]!.cakto_subscription_id).toBe('csub_9');
    expect(estado()).toEqual({ assinatura: 'pending', conta: 'paused', acessoAte: null });
  });
});

// ---------------------------------------------------------------------------
// Camada de provedor: qual gateway vende e qual gateway cuida de um vinculo.
// ---------------------------------------------------------------------------

describe('provedor de pagamento', () => {
  it('sem PAYMENT_PROVIDER o Asaas continua sendo o padrao', () => {
    expect(provedorDeVenda(baseEnv())).toBe('asaas');
  });

  it('PAYMENT_PROVIDER=cakto troca o provedor das vendas novas', () => {
    expect(provedorDeVenda(baseEnv({ PAYMENT_PROVIDER: 'cakto' }))).toBe('cakto');
  });

  it('valor desconhecido nao cai num padrao silencioso: null (checkout desligado)', () => {
    expect(provedorDeVenda(baseEnv({ PAYMENT_PROVIDER: 'stripe' }))).toBeNull();
  });

  it('cancelar um vinculo do Asaas chama o Asaas, mesmo com a Cakto vendendo', async () => {
    vi.mocked(cancelSubscription).mockClear();
    const ok = await provedorDoVinculo({ provider: 'asaas' }).cancelarRenovacao(
      baseEnv({ PAYMENT_PROVIDER: 'cakto' }),
      { provider: 'asaas', asaas_subscription_id: 'sub_9' },
    );
    expect(ok).toBe(true);
    expect(cancelSubscription).toHaveBeenCalledWith(expect.anything(), 'sub_9');
  });

  it('cancelar um vinculo da Cakto pede token e chama o cancel da assinatura', async () => {
    const chamadas: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        chamadas.push({ url, init });
        if (url.endsWith('/public_api/token/')) {
          return Response.json({ access_token: 'tok', expires_in: 36000, token_type: 'Bearer' });
        }
        return Response.json({ detail: 'ok', status: 'canceled' });
      }),
    );
    const ok = await provedorDoVinculo({ provider: 'cakto' }).cancelarRenovacao(baseEnv(), {
      provider: 'cakto',
      cakto_subscription_id: 'csub_1',
    });
    expect(ok).toBe(true);
    expect(chamadas.map((c) => c.url)).toEqual([
      'https://api.cakto.com.br/public_api/token/',
      'https://api.cakto.com.br/public_api/subscriptions/csub_1/cancel/',
    ]);
    const token = chamadas[0]!.init!;
    expect(token.method).toBe('POST');
    expect(String(token.body)).toBe('client_id=cid&client_secret=csecret');
    expect(new Headers(chamadas[1]!.init!.headers).get('authorization')).toBe('Bearer tok');
  });

  // B9 da auditoria: sem id da assinatura so ha "nada a desligar" quando o
  // vinculo nunca foi pago. Pago e sem id, quem cancela e o operador.
  it.each([
    ['asaas', 'pending', true],
    ['asaas', 'active', false],
    ['cakto', 'pending', true],
    ['cakto', 'active', false],
  ])('%s sem id da assinatura, vinculo %s: cancelar devolve %s', async (provider, status, esperado) => {
    const ok = await provedorDoVinculo({ provider }).cancelarRenovacao(baseEnv(), {
      provider,
      status,
    });
    expect(ok).toBe(esperado);
  });

  it('Cakto fora do ar no cancelamento: false (o painel nao marca cancelado)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/token/')
          ? Response.json({ access_token: 'tok2', expires_in: 36000 })
          : new Response('erro', { status: 503 }),
      ),
    );
    const ok = await provedorDoVinculo({ provider: 'cakto' }).cancelarRenovacao(
      baseEnv({ CAKTO_CLIENT_ID: 'cid-2' }),
      { provider: 'cakto', cakto_subscription_id: 'csub_1' },
    );
    expect(ok).toBe(false);
  });

  it('proxima cobranca da Cakto vem do next_payment_date da assinatura', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/token/')
          ? Response.json({ access_token: 'tok3', expires_in: 36000 })
          : Response.json({ id: 'csub_1', status: 'active', next_payment_date: '2027-01-10' }),
      ),
    );
    const proxima = await provedorDoVinculo({ provider: 'cakto' }).proximaCobranca(
      baseEnv({ CAKTO_CLIENT_ID: 'cid-3' }),
      { provider: 'cakto', cakto_subscription_id: 'csub_1' },
    );
    expect(proxima).toBe('2027-01-10');
  });
});

// ---------------------------------------------------------------------------
// Checkout com a Cakto vendendo.
// ---------------------------------------------------------------------------

const PEDIDO = {
  name: 'Maria Teste',
  email: 'maria@example.com',
  cpf_cnpj: '529.982.247-25',
  payment_method: 'pix_automatic',
};

function postCheckout(env: Env, body: unknown = PEDIDO) {
  return app.request(
    '/checkout',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
      body: JSON.stringify(body),
    },
    env,
  );
}

describe('POST /checkout com PAYMENT_PROVIDER=cakto', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => Response.json({items: []}))));
  it('recusa quando a conta mestra lotou ou devolveu uma lista parcial', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({items: [{id: 'externa'}]})));
    expect((await postCheckout(envCakto({ SEAT_CAP: '1' }))).status).toBe(503);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({items: [], cursor: 'more'})));
    expect((await postCheckout(envCakto())).status).toBe(502);
    expect(db.billing).toHaveLength(0);
  });
  const envCakto = (o: Partial<Env> = {}) =>
    baseEnv({ PAYMENT_PROVIDER: 'cakto', PLAN_PRICE_BRL: '67', ...o });

  it('devolve o link da oferta com um callback opaco e grava o vinculo pendente da Cakto', async () => {
    const res = await postCheckout(envCakto({ CAKTO_MONTHLY_CHECKOUT_SLUG: 'a8BcHrY_1488318' }));
    expect(res.status).toBe(200);
    const corpo = (await res.json()) as { data: { checkout_url: string; method: string; value: number } };
    const url = new URL(corpo.data.checkout_url);
    expect(url.origin + url.pathname).toBe('https://pay.cakto.com.br/a8BcHrY_1488318');
    const ref = url.searchParams.get('callback')!;
    // Opaco e sem dado pessoal (doc: so letras, digitos e ._~-, ate 255).
    expect(ref).toMatch(/^[0-9a-f]{64}$/);
    expect(corpo.data.method).toBe('cakto');
    expect(corpo.data.value).toBe(67);
    expect(db.billing).toEqual([
      expect.objectContaining({ provider: 'cakto', status: 'pending', cakto_ref: ref, cakto_offer_id: 'a8BcHrY' }),
    ]);
  });

  it('abre a oferta anual, aceita o webhook da oferta comprada e concede um ano', async () => {
    const env = envCakto({ CAKTO_ANNUAL_OFFER_ID: 'anual', ANNUAL_PLAN_PRICE_BRL: '600' });
    const res = await postCheckout(env, { ...PEDIDO, period: 'annual' });
    const { data } = await res.json() as { data: { checkout_url: string; value: number } };
    const url = new URL(data.checkout_url);
    expect(url.pathname).toBe('/anual');
    expect(data.value).toBe(600);
    const pedido = { callback: url.searchParams.get('callback'), paidAt: '2027-01-15T00:00:00Z' };
    await postCakto(eventoCakto('purchase_approved', { ...pedido, offer: { id: 'mensal' } }));
    expect(db.billing[0]?.status).toBe('pending');
    await postCakto(eventoCakto('purchase_approved', { ...pedido, id: 'ord_anual', offer: { id: 'anual' } }));
    expect(db.billing[0]?.access_until).toBe('2028-01-15T00:00:00.000Z');
  });

  it.each([
    ['monthly', '2027-01-31T21:42:55Z', '2027-02-28T21:42:55.000Z'],
    ['monthly', '2028-01-31T21:42:55Z', '2028-02-29T21:42:55.000Z'],
    ['annual', '2028-02-29T21:42:55Z', '2029-02-28T21:42:55.000Z'],
  ])('limita o periodo %s iniciado em %s ao ultimo dia do mes', async (period, paidAt, fim) => {
    prepara('cakto', { assinatura: 'active', conta: 'active' });
    Object.assign(db.billing[0]!, { billing_period: period });
    await postCakto(eventoCakto('subscription_renewed', { subscription: { id: 'csub_1' }, paidAt }));
    expect(db.billing[0]?.access_until).toBe(fim);
  });

  it('aceita o site no dominio da PlugIn e ainda o endereco antigo', async () => {
    const env = envCakto();
    for (const origem of ['https://www.pluginapi.com.br', 'https://pluginapi.com.br', 'https://app.playbooklab.com.br']) {
      const r = await app.request('/checkout/config', { headers: { Origin: origem } }, env);
      expect(r.headers.get('Access-Control-Allow-Origin')).toBe(origem);
    }
    const fora = await app.request('/checkout/config', { headers: { Origin: 'https://pluginapi.com.br.evil.com' } }, env);
    expect(fora.status).toBe(403);
  });

  it('anuncia o preco total e reabre somente a oferta pendente original', async () => {
    const env = envCakto({ CAKTO_ANNUAL_OFFER_ID: 'anual', ANNUAL_PLAN_PRICE_BRL: '600' });
    const config = await app.request('/checkout/config', { headers: { Origin: 'https://app.playbooklab.com.br' } }, env);
    expect(config.headers.get('Access-Control-Allow-Origin')).toBe('https://app.playbooklab.com.br');
    expect(await config.json()).toEqual({ data: { provider: 'cakto', annual: true, annual_price: 600 } });
    const pedido = { ...PEDIDO, period: 'annual' };
    const first = await (await postCheckout(env, pedido)).json() as { data: { checkout_url: string } };
    expect((await postCheckout(env, PEDIDO)).status).toBe(409);
    const retry = await (await postCheckout(env, pedido)).json() as { data: { checkout_url: string; portal: unknown } };
    expect(retry.data.checkout_url).toBe(first.data.checkout_url);
    expect(retry.data.portal).toBeNull();
    expect(db.billing).toHaveLength(1);
  });

  it('recusa oferta incompleta e periodo desconhecido antes de criar uma venda', async () => {
    const env = envCakto({ CAKTO_ANNUAL_OFFER_ID: 'anual' });
    const config = await app.request('/checkout/config', {}, env);
    expect(await config.json()).toEqual({ data: { provider: 'cakto', annual: false, annual_price: null } });
    expect((await postCheckout(env, { ...PEDIDO, period: 'annual' })).status).toBe(409);
    expect((await postCheckout(env, { ...PEDIDO, period: 'weekly' })).status).toBe(400);
    expect(db.billing).toHaveLength(0);
  });

  // Conta adicional pela Cakto: cada conta extra e uma assinatura propria na
  // Cakto (a Cakto nao muda valor de assinatura existente), mas o assento
  // nasce no GRUPO de quem pediu no painel, como no Asaas (F2.29/F2.31).
  it('assento adicional: nasce no grupo de quem pediu, abre o link da Cakto e ativa pelo callback', async () => {
    const SEAT = `lk_seat_${'c'.repeat(64)}`;
    const SESSAO = `lk_portal_${'e'.repeat(64)}`;
    vi.mocked(lerSeatToken).mockResolvedValueOnce({ tenantId: 'tenant-origem', groupId: 'tenant-origem' });
    vi.mocked(resolvePortalToken).mockResolvedValueOnce({ session: { tenantId: 'tenant-origem' } } as never);
    vi.mocked(consumirSeatToken).mockResolvedValueOnce(true);
    const res = await app.request(
      '/checkout',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'X-PORTAL-TOKEN': SESSAO },
        body: JSON.stringify({ ...PEDIDO, seat_token: SEAT }),
      },
      envCakto(),
    );
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { checkout_url: string; method: string } };
    expect(data.method).toBe('cakto');
    const ref = new URL(data.checkout_url).searchParams.get('callback')!;

    const [novo] = Object.entries(db.tenants);
    expect(novo?.[1]).toMatchObject({ group_id: 'tenant-origem' });
    expect(consumirSeatToken).toHaveBeenCalledWith(expect.anything(), SEAT);
    expect(garantirGrupo).toHaveBeenCalledWith(expect.anything(), 'tenant-origem', 'tenant-origem');
    expect(db.billing).toEqual([expect.objectContaining({ tenant_id: novo?.[0], cakto_ref: ref, status: 'pending' })]);

    await postCakto(eventoCakto('purchase_approved', { callback: ref, id: 'ord_extra', offer: { id: db.billing[0]!.cakto_offer_id } }));
    expect(db.billing[0]?.status).toBe('active');
  });

  it('assento adicional sem a sessao do painel que gerou o token: 401, nada criado', async () => {
    vi.mocked(lerSeatToken).mockResolvedValueOnce({ tenantId: 'tenant-origem', groupId: 'tenant-origem' });
    const res = await postCheckout(envCakto(), { ...PEDIDO, seat_token: `lk_seat_${'c'.repeat(64)}` });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'invalid_seat_token' });
    expect(db.billing).toHaveLength(0);
    expect(Object.keys(db.tenants)).toHaveLength(0);
  });

  it('o mesmo comprador tentando de novo recebe o MESMO link, sem tenant novo', async () => {
    const env = envCakto();
    const a = (await (await postCheckout(env)).json()) as { data: { checkout_url: string } };
    const b = (await (await postCheckout(env)).json()) as { data: { checkout_url: string } };
    expect(b.data.checkout_url).toBe(a.data.checkout_url);
    expect(db.billing).toHaveLength(1);
  });

  it('checkout hospedado aceita pagamento sem credencial de gestão da conta', async () => {
    const env = envCakto({ CAKTO_CLIENT_ID: undefined, CAKTO_CLIENT_SECRET: undefined });
    const resposta = await postCheckout(env);
    expect(resposta.status).toBe(200);
  });

  it('Cakto sem oferta ou sem segredo de webhook: a rota nem existe (404)', async () => {
    expect((await postCheckout(envCakto({ CAKTO_OFFER_ID: undefined }))).status).toBe(404);
    expect((await postCheckout(envCakto({ CAKTO_WEBHOOK_SECRET: undefined }))).status).toBe(404);
  });

  it('PAYMENT_PROVIDER desconhecido: 404, nada criado', async () => {
    const res = await postCheckout(baseEnv({ PAYMENT_PROVIDER: 'stripe', ASAAS_API_KEY: 'k' }));
    expect(res.status).toBe(404);
    expect(db.billing).toHaveLength(0);
  });
});

it('retorno Cakto mantém o tenant cancelado até aprovar a nova oferta e ignora a assinatura antiga', async () => {
  const env = baseEnv({ PAYMENT_PROVIDER: 'cakto' });
  const { iniciarRetorno } = await import('../src/lib/retornoCakto');
  db.tenants.t1 = {};
  db.billing.push({ tenant_id: 't1', status: 'canceled', provider: 'cakto', cakto_subscription_id: 'antiga', cakto_ref: 'ref-antiga' });
  db.accounts.push({ tenant_id: 't1', id: 'linkedin-original', status: 'paused' });
  expect((await app.request('/portal/reactivate', { method: 'POST' }, env)).status).toBe(401);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({items: []})));
  const oferta = { id: 'mensal', preco: 67 };
  const url = await iniciarRetorno(env, 't1', oferta);
  expect(await iniciarRetorno(env, 't1', oferta)).toBe(url);
  const callback = new URL(url!).searchParams.get('callback');
  const pedido = { id: 'novo-pedido', callback, subscription: { id: 'nova' }, offer: { id: 'mensal' }, paidAt: '2027-01-15T00:00:00Z' };
  await postCakto(eventoCakto('subscription_created', pedido));
  await postCakto(eventoCakto('purchase_approved', { ...pedido, offer: { id: 'outra' } }));
  expect(db.billing[0]?.status).toBe('canceled');
  await postCakto(eventoCakto('purchase_approved', pedido));
  await postCakto(eventoCakto('subscription_canceled', { callback: 'ref-antiga', subscription: { id: 'antiga' } }));
  expect(db.billing).toHaveLength(1);
  expect(db.billing[0]).toMatchObject({ tenant_id: 't1', status: 'active', cakto_subscription_id: 'nova' });
  expect(db.accounts).toEqual([{ tenant_id: 't1', id: 'linkedin-original', status: 'active' }]);
});
