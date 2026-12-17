import type { Env } from '../types';
import { caktoVendaConfigurada, linkDeCheckout } from './cakto';
import { reserveCaktoSeat } from './capacidadeCakto';
import { randomHex32 } from './random';
import { supabaseSelect, supabaseUpdate } from './supabase';

interface Oferta { id: string; preco: number }
interface Intencao { return_ref: string; return_offer_id: string; return_price_brl: number }

export function ofertaParaRetorno(env: Env, linha: {provider: string | null; status: string; billing_period?: string}): Oferta | null {
  if (env.PAYMENT_PROVIDER !== 'cakto' || !caktoVendaConfigurada(env) || linha.provider !== 'cakto' || linha.status !== 'canceled') return null;
  const anual = linha.billing_period === 'annual';
  const id = anual ? env.CAKTO_ANNUAL_OFFER_ID : env.CAKTO_OFFER_ID;
  const preco = Number(anual ? env.ANNUAL_PLAN_PRICE_BRL : env.PLAN_PRICE_BRL ?? 67);
  if (!id || (anual && id === env.CAKTO_OFFER_ID) || !Number.isFinite(preco) || preco <= 0) return null;
  return { id, preco };
}

export async function iniciarRetorno(env: Env, tenantId: string, oferta: Oferta): Promise<string | null> {
  const row = await reserveCaktoSeat(env, tenantId, randomHex32(), null, oferta.id, oferta.preco);
  if (row?.reserved === false) throw new Error('sold_out');
  return row?.checkout_ref && row.offer_id ? linkDeCheckout(env, row.offer_id, row.checkout_ref) : null;
}

export async function confirmarRetorno(env: Env, ref: string, assinatura: string, oferta: string, pedidoId: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(ref)) return false;
  const filtro = { provider: 'eq.cakto', status: 'eq.canceled', return_ref: 'eq.' + ref, return_offer_id: 'eq.' + oferta };
  const [linha] = await supabaseSelect<Intencao & {cakto_subscription_id: string | null}>(env, 'billing_subscriptions', {
    ...filtro, select: 'return_price_brl,cakto_subscription_id',
  });
  if (!linha || linha.cakto_subscription_id === assinatura) return false;
  const atualizadas = await supabaseUpdate(env, 'billing_subscriptions', filtro, {
    status: 'pending', cakto_ref: ref, cakto_offer_id: oferta, plan_price_brl: linha.return_price_brl,
    cakto_subscription_id: assinatura, cakto_order_id: pedidoId, updated_at: new Date().toISOString(),
    return_ref: null, return_offer_id: null, return_price_brl: null, return_reserved_until: null,
  });
  return atualizadas.length > 0;
}
