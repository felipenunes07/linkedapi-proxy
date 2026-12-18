import { describe, it, expect, vi } from 'vitest';
import type { Env } from '../src/types';

const atualizado: Record<string, unknown>[] = [];
vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(async () => [{ return_price_brl: 67, cakto_subscription_id: 'sub-antiga' }]),
  supabaseUpdate: vi.fn(async (_env: Env, _t: string, _f: unknown, patch: Record<string, unknown>) => {
    atualizado.push(patch);
    return [patch];
  }),
}));

import { ofertaParaRetorno, confirmarRetorno } from '../src/lib/retornoCakto';

// Lançamento só com o plano mensal: sem oferta anual configurada, quem tinha
// anual e cancelou volta pelo mensal, e passa a ser mensal de verdade.
const env = {
  PAYMENT_PROVIDER: 'cakto',
  CAKTO_OFFER_ID: 't3x5hmf',
  CAKTO_MONTHLY_CHECKOUT_SLUG: 't3x5hmf_1488318',
  CAKTO_WEBHOOK_SECRET: 'x',
  PLAN_PRICE_BRL: '67',
} as unknown as Env;

describe('só mensal', () => {
  it('cliente anual cancelado volta pela oferta mensal', () => {
    expect(ofertaParaRetorno(env, { provider: 'cakto', status: 'canceled', billing_period: 'annual' })).toEqual({ id: 't3x5hmf', preco: 67 });
  });

  it('cliente mensal cancelado continua voltando pelo mensal', () => {
    expect(ofertaParaRetorno(env, { provider: 'cakto', status: 'canceled', billing_period: 'monthly' })).toEqual({ id: 't3x5hmf', preco: 67 });
  });

  it('volta pela oferta mensal grava o periodo mensal (pagamento de 67 nao vale 12 meses)', async () => {
    atualizado.length = 0;
    expect(await confirmarRetorno(env, 'a'.repeat(64), 'sub-nova', 't3x5hmf', 'ped-1')).toBe(true);
    expect(atualizado[0]).toMatchObject({ billing_period: 'monthly', cakto_offer_id: 't3x5hmf' });
  });

  it('volta pela oferta anual, quando ela existe, grava anual', async () => {
    atualizado.length = 0;
    const comAnual = { ...env, CAKTO_ANNUAL_OFFER_ID: 'nhubazr', ANNUAL_PLAN_PRICE_BRL: '643.20' } as Env;
    expect(await confirmarRetorno(comAnual, 'b'.repeat(64), 'sub-nova', 'nhubazr', 'ped-2')).toBe(true);
    expect(atualizado[0]).toMatchObject({ billing_period: 'annual' });
  });
});
