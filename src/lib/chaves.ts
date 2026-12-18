import type { Env } from '../types';
import { supabaseInsert, supabaseSelect, supabaseUpdate } from './supabase';
import { hashApiKey } from './hash';
import { randomHex32 } from './random';

// Varias chaves por conta (F2.47): cada uma com nome, validade opcional e
// revogacao propria, como no painel de chaves das APIs de mercado. Uma conta
// (tenant) tem ate MAX_ACTIVE_KEYS chaves nao revogadas. Revogar e soft
// (status + revoked_at), nunca delete: trilha de auditoria (D3, 0002).
//
// O valor em claro so existe na resposta da criacao. Do banco sai, no maximo,
// o key_hint (4 ultimos caracteres) para o cliente reconhecer a chave.

export const MAX_ACTIVE_KEYS = 20;
export const DEFAULT_KEY_NAME = 'Chave principal';
const MAX_NAME = 60;
// Validade maxima de 5 anos: sem teto, "validade" vira "nunca" com outro nome.
const MAX_VALIDITY_MS = 5 * 365 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLIC_SELECT = 'id,name,key_hint,created_at,expires_at,last_used_at';

export interface PublicKey {
  id: string;
  name: string;
  hint: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  expired: boolean;
}

interface KeyRow {
  id: string;
  name: string | null;
  key_hint: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
}

export function chaveVencida(expiresAt: string | null | undefined, agora = Date.now()): boolean {
  return typeof expiresAt === 'string' && Date.parse(expiresAt) <= agora;
}

export function parseKeyName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_NAME) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

// Validade: ausente/null = nao expira. Senao, data ISO no futuro e dentro do
// teto. `undefined` no retorno = valor invalido (400).
export function parseExpiry(value: unknown, agora = Date.now()): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= agora || ms - agora > MAX_VALIDITY_MS) return undefined;
  return new Date(ms).toISOString();
}

export function isKeyId(value: string): boolean {
  return UUID.test(value);
}

// Projecao explicita: o que sai numa resposta nunca depende so do select.
function publica(row: KeyRow, agora: number): PublicKey {
  return {
    id: row.id,
    name: row.name ?? DEFAULT_KEY_NAME,
    hint: row.key_hint ?? null,
    created_at: row.created_at,
    expires_at: row.expires_at ?? null,
    last_used_at: row.last_used_at ?? null,
    expired: chaveVencida(row.expires_at, agora),
  };
}

// Chaves nao revogadas da conta, vencidas inclusive (o painel mostra a
// vencida para o cliente entender por que a integracao parou).
export async function listKeys(env: Env, tenantId: string): Promise<PublicKey[]> {
  const rows = await supabaseSelect<KeyRow>(env, 'api_keys', {
    tenant_id: `eq.${tenantId}`,
    status: 'eq.active',
    select: PUBLIC_SELECT,
    order: 'created_at.asc',
  });
  const agora = Date.now();
  return rows.map((r) => publica(r, agora));
}

// Emite uma chave e devolve o valor em claro UMA vez. Nao mexe nas outras.
export async function emitirChave(
  env: Env,
  tenantId: string,
  input: { name: string; expiresAt: string | null },
): Promise<{ apiKey: string; key: PublicKey }> {
  const apiKey = `lk_live_${randomHex32()}`;
  const [row] = await supabaseInsert<KeyRow>(env, 'api_keys', {
    tenant_id: tenantId,
    key_hash: await hashApiKey(apiKey),
    status: 'active',
    name: input.name,
    key_hint: apiKey.slice(-4),
    expires_at: input.expiresAt,
  });
  if (!row) throw new Error('api_key_insert_empty');
  // Projecao a partir do que foi pedido, nao do eco do banco: o insert pode
  // devolver colunas a mais (key_hash), e nada disso sai.
  const key = publica(
    {
      id: row.id,
      name: input.name,
      key_hint: apiKey.slice(-4),
      created_at: row.created_at,
      expires_at: input.expiresAt,
      last_used_at: null,
    },
    Date.now(),
  );
  return { apiKey, key };
}

// Cria uma chave nomeada, respeitando o teto de chaves ativas da conta.
export async function createKey(
  env: Env,
  tenantId: string,
  input: { name: string; expiresAt: string | null },
): Promise<{ apiKey: string; key: PublicKey } | 'limit'> {
  const atuais = await supabaseSelect<{ id: string }>(env, 'api_keys', {
    tenant_id: `eq.${tenantId}`,
    status: 'eq.active',
    select: 'id',
  });
  if (atuais.length >= MAX_ACTIVE_KEYS) return 'limit';
  return emitirChave(env, tenantId, input);
}

// Revoga UMA chave desta conta. As outras seguem valendo. false = nao existe,
// ja revogada, ou e de outra conta (o chamador responde 404 nos tres casos).
export async function revokeKey(env: Env, tenantId: string, id: string): Promise<boolean> {
  const filtro = { id: `eq.${id}`, tenant_id: `eq.${tenantId}`, status: 'eq.active' };
  const rows = await supabaseSelect<{ id: string }>(env, 'api_keys', {
    ...filtro,
    select: 'id',
    limit: '1',
  });
  if (!rows[0]) return false;
  await supabaseUpdate(env, 'api_keys', filtro, {
    status: 'revoked',
    revoked_at: new Date().toISOString(),
  });
  return true;
}
