import type { Env } from '../types';
import { secretsEqual } from './hash';

// Cliente minimo da Cakto (segundo gateway, desligado por padrao: so vende com
// PAYMENT_PROVIDER=cakto). Fonte: so a documentacao oficial, docs.cakto.com.br.
//
// Mesma disciplina do Asaas: client_id, client_secret, token e secret do
// webhook nunca saem do servidor nem aparecem em log ou resposta.

const BASE = 'https://api.cakto.com.br';
const CHECKOUT_HOST = 'https://pay.cakto.com.br';
const TIMEOUT_MS = 10_000;

// Doc (conceitos/webhooks): a amostra oficial recusa assinatura com mais de 5
// minutos. Fecha o reenvio de uma entrega capturada.
const TOLERANCIA_ASSINATURA_S = 5 * 60;

export function caktoVendaConfigurada(env: Env): boolean {
  return Boolean(env.CAKTO_OFFER_ID && env.CAKTO_WEBHOOK_SECRET);
}

// Checkout hospedado: nao ha endpoint de "criar checkout". O link e fixo por
// oferta e o unico parametro documentado e `callback` (letras, digitos e ._~-,
// ate 255), que volta em todo webhook de pedido como data.callback. E a nossa
// ancora: um valor opaco, nunca dado pessoal.
export function linkDeCheckout(env: Env, offerId: string, ref: string): string {
  const slug = offerId === env.CAKTO_OFFER_ID ? env.CAKTO_MONTHLY_CHECKOUT_SLUG || offerId : offerId;
  const url = new URL(`${CHECKOUT_HOST}/${encodeURIComponent(slug)}`);
  url.searchParams.set('callback', ref);
  return url.toString();
}

// Assinatura do webhook (doc: X-Cakto-Signature = "v1=" + hex de
// HMAC-SHA256(secret, "{X-Cakto-Timestamp}.{corpo cru}")). O header pode vir
// com varias versoes separadas por virgula; vale a v1.
export async function assinaturaValida(
  secret: string,
  timestamp: string | undefined,
  header: string | undefined,
  corpoCru: string,
  agoraMs = Date.now(),
): Promise<boolean> {
  if (!timestamp || !header || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(agoraMs / 1000 - Number(timestamp)) > TOLERANCIA_ASSINATURA_S) return false;
  const v1 = header
    .split(',')
    .map((p) => p.trim())
    .find((p) => p.startsWith('v1='));
  if (!v1) return false;
  const chave = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    chave,
    new TextEncoder().encode(`${timestamp}.${corpoCru}`),
  );
  const esperado = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return secretsEqual(v1, `v1=${esperado}`);
}

// Metodo do pedido (data.paymentMethod) para o vocabulario que o painel ja
// mostra. Desconhecido fica null: o painel diz so "assinatura".
const METODOS: Record<string, string> = {
  pix: 'pix',
  pix_auto: 'pix_automatic',
  credit_card: 'card',
};

export function metodoDoPedido(paymentMethod: string | null): string | null {
  return paymentMethod ? (METODOS[paymentMethod] ?? null) : null;
}

// Token OAuth (doc: POST /public_api/token/, form com client_id e
// client_secret, dura 36000 s, emissao limitada a 20/min por IP). Cache por
// isolate, renovado com 10 min de folga. Por client_id, para que trocar a
// credencial nao reaproveite o token da antiga.
const tokens = new Map<string, { valor: string; venceEm: number }>();

async function token(env: Env): Promise<string> {
  const id = env.CAKTO_CLIENT_ID;
  const segredo = env.CAKTO_CLIENT_SECRET;
  if (!id || !segredo) throw new Error('cakto_not_configured');
  const guardado = tokens.get(id);
  if (guardado && guardado.venceEm > Date.now()) return guardado.valor;

  let res: Response;
  try {
    res = await fetch(`${BASE}/public_api/token/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, client_secret: segredo }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error('cakto_unreachable');
  }
  if (!res.ok) throw new Error(`cakto_token_failed:${res.status}`);
  const data = (await res.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown };
  if (typeof data.access_token !== 'string') throw new Error('cakto_token_failed:no_token');
  const duracaoS = typeof data.expires_in === 'number' ? data.expires_in : 36000;
  tokens.set(id, { valor: data.access_token, venceEm: Date.now() + (duracaoS - 600) * 1000 });
  return data.access_token;
}

async function caktoFetch(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const bearer = await token(env);
  try {
    return await fetch(`${BASE}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error('cakto_unreachable');
  }
}

// Doc (subscriptions/cancel): cancela NA HORA, sem opcao de fim de periodo, e
// sem corpo. O nosso acesso nao segue isso: quem manda e o access_until (ver
// aplicarEfeitoDeAcesso). Qualquer recusa (inclusive o 400 de "estado nao
// permite") e false: o painel nao diz "cancelado" sem a Cakto confirmar.
export async function cancelarAssinatura(env: Env, id: string): Promise<boolean> {
  const res = await caktoFetch(env, `/public_api/subscriptions/${encodeURIComponent(id)}/cancel/`, {
    method: 'POST',
  });
  if (!res.ok) console.error(`cakto_cancel_failed:${res.status}`);
  return res.ok;
}

// Doc (orders/retrieve): estado do pedido e quando foi pago. O prazo do
// reembolso sai daqui, nao do nosso banco.
export async function pedido(env: Env, id: string): Promise<{ status: string; paidAt: string | null } | null> {
  const res = await caktoFetch(env, `/public_api/orders/${encodeURIComponent(id)}/`);
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as { status?: unknown; paidAt?: unknown };
  if (typeof data.status !== 'string') return null;
  return { status: data.status, paidAt: typeof data.paidAt === 'string' ? data.paidAt : null };
}

// Doc (orders/refund): pede o reembolso total, sem corpo. A Cakto so solicita;
// o webhook `refund` chega quando a adquirente confirma.
export async function reembolsarPedido(env: Env, id: string): Promise<boolean> {
  const res = await caktoFetch(env, `/public_api/orders/${encodeURIComponent(id)}/refund/`, { method: 'POST' });
  if (!res.ok) console.error(`cakto_refund_failed:${res.status}`);
  return res.ok;
}

// Doc (subscriptions/retrieve): next_payment_date da assinatura.
export async function proximaCobranca(env: Env, id: string): Promise<string | null> {
  const res = await caktoFetch(env, `/public_api/subscriptions/${encodeURIComponent(id)}/`);
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as { next_payment_date?: unknown };
  return typeof data.next_payment_date === 'string' ? data.next_payment_date : null;
}
