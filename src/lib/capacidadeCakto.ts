import type { Env } from '../types';
import { listAccounts } from './unipile';
import { supabaseRpcSelect } from './supabase';

export async function reserveCaktoSeat(env: Env, tenant: string, ref: string, period: string | null, offer: string, price: number) {
  const cap = Number(env.SEAT_CAP ?? 10);
  if (!Number.isSafeInteger(cap) || cap < 0) throw new Error('invalid_seat_cap');
  const response = await listAccounts(env);
  if (!response.ok) throw new Error('capacity_unavailable');
  const master = await response.json<{ items?: {id?: string}[]; cursor?: string; total_count?: number }>();
  if (!Array.isArray(master.items) || master.cursor || (master.total_count !== undefined && master.total_count !== master.items.length) || master.items.some((item) => typeof item?.id !== 'string' || !item.id)) {
    throw new Error('capacity_incomplete');
  }
  const [row] = await supabaseRpcSelect<{ reserved: boolean; checkout_ref: string; offer_id: string }>(env, 'reserve_cakto_checkout', {
    p_tenant: tenant, p_ref: ref, p_period: period, p_offer: offer, p_price: price,
    p_cap: cap, p_master_ids: master.items.map((item) => item.id), p_return: period === null,
  });
  return row;
}
