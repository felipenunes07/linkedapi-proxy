import type { Env } from '../types';
import { supabaseInsert, supabaseRpcSelect, supabaseSelect, supabaseUpdate } from './supabase';
import { assinaturaValendo } from './billing';
import { sendEmail } from './email';
import { createPortalToken } from './portal';

// Senha opcional do painel (F2.48). Uma por GRUPO de assentos, so o hash no
// banco. Quem esquece entra pelo link do e-mail e cria outra.

export const SENHA_MIN = 10;
export const SENHA_MAX = 128;
const MAX_TENTATIVAS_POR_GRUPO = 20;

// O Workers recusa mais de 100 mil iteracoes de PBKDF2 por chamada. Encadear
// seis chamadas (a saida de uma e a entrada da outra) da as 600 mil da OWASP.
const RODADAS = 6;
const ITERACOES = 100_000;
const FORMATO = /^pbkdf2-sha256\$(\d{1,2})\$(\d{1,6})\$([0-9a-f]{32})\$([0-9a-f]{64})$/;

function paraHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function deHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (par) => parseInt(par, 16));
}

async function derivar(
  senha: string,
  salt: Uint8Array,
  rodadas: number,
  iterations: number,
): Promise<Uint8Array> {
  let entrada = new TextEncoder().encode(senha.normalize('NFKC'));
  for (let i = 0; i < rodadas; i += 1) {
    const chave = await crypto.subtle.importKey('raw', entrada, 'PBKDF2', false, ['deriveBits']);
    entrada = new Uint8Array(
      await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, chave, 256),
    );
  }
  return entrada;
}

export async function hashSenha(senha: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivar(senha, salt, RODADAS, ITERACOES);
  return `pbkdf2-sha256$${RODADAS}$${ITERACOES}$${paraHex(salt)}$${paraHex(hash)}`;
}

export async function conferirSenha(senha: string, guardado: string): Promise<boolean> {
  const m = FORMATO.exec(guardado);
  if (!m) return false;
  const obtido = await derivar(senha, deHex(m[3]!), Number(m[1]), Number(m[2]));
  const esperado = deHex(m[4]!);
  let diferenca = 0;
  for (let i = 0; i < esperado.length; i += 1) diferenca |= obtido[i]! ^ esperado[i]!;
  return diferenca === 0;
}

export function senhaAceitavel(senha: unknown, email: string | null): senha is string {
  if (typeof senha !== 'string' || senha.length < SENHA_MIN || senha.length > SENHA_MAX) {
    return false;
  }
  return new Set(senha).size >= 4 && senha.trim().toLowerCase() !== email;
}

export async function senhaDoGrupo(env: Env, groupId: string): Promise<string | null> {
  const rows = await supabaseSelect<{ password_hash: string }>(env, 'portal_passwords', {
    group_id: `eq.${groupId}`,
    select: 'password_hash',
    limit: '1',
  });
  return rows[0]?.password_hash ?? null;
}

// Conta a tentativa ANTES de conferir. Acerto zera o contador.
export async function tentarSenha(
  env: Env,
  groupId: string,
  senha: string,
  guardado: string,
): Promise<boolean> {
  const [tentativa] = await supabaseRpcSelect<{ allowed: boolean }>(env, 'portal_password_attempt', {
    p_group: groupId,
    p_max: MAX_TENTATIVAS_POR_GRUPO,
  });
  const confere = await conferirSenha(senha, guardado);
  if (!tentativa?.allowed || !confere) return false;
  await supabaseUpdate(env, 'portal_passwords', { group_id: `eq.${groupId}` }, { failed_count: 0 });
  return true;
}

export async function gravarSenha(env: Env, groupId: string, senha: string): Promise<void> {
  const password_hash = await hashSenha(senha);
  const trocadas = await supabaseUpdate(
    env,
    'portal_passwords',
    { group_id: `eq.${groupId}` },
    { password_hash, failed_count: 0, updated_at: new Date().toISOString() },
  );
  if (trocadas.length === 0) {
    await supabaseInsert(env, 'portal_passwords', { group_id: groupId, password_hash });
  }
}

interface CandidatoRow {
  tenant_id: string;
  group_id: string;
  password_hash: string;
  status: string;
  access_until: string | null;
}

// Conta sem senha ou inexistente tambem custa uma derivacao: sem isso o tempo
// de resposta diria quais e-mails tem senha.
const HASH_FALSO = `pbkdf2-sha256$${RODADAS}$${ITERACOES}$${'0'.repeat(32)}$${'0'.repeat(64)}`;
const GRUPO_FALSO = '00000000-0000-0000-0000-000000000000';

// null para qualquer falha (conta inexistente, sem senha, senha errada ou
// tentativas esgotadas): quem chama responde igual em todos os casos.
export async function entrarComSenha(
  env: Env,
  email: string,
  senha: string,
): Promise<{ token: string; expiresAt: string } | null> {
  const linhas = await supabaseRpcSelect<CandidatoRow>(env, 'find_portal_passwords', {
    p_email: email,
  });
  // Mesma regra do link: em dia, em atraso ou cancelada no periodo pago.
  const porGrupo = new Map<string, CandidatoRow>();
  for (const l of linhas) {
    if (l.status === 'canceled' && !assinaturaValendo(l)) continue;
    if (!porGrupo.has(l.group_id)) porGrupo.set(l.group_id, l);
  }
  if (porGrupo.size === 0) {
    await tentarSenha(env, GRUPO_FALSO, senha, HASH_FALSO);
    return null;
  }
  for (const c of porGrupo.values()) {
    if (await tentarSenha(env, c.group_id, senha, c.password_hash)) {
      return createPortalToken(env, c.tenant_id);
    }
  }
  return null;
}

// Aviso ao dono: se nao foi ele, ainda da tempo de recuperar pelo link.
export async function avisarSenhaAlterada(env: Env, email: string, criada: boolean): Promise<void> {
  const acao = criada ? 'criada' : 'alterada';
  const texto =
    `A senha do seu painel da PlugIn foi ${acao}. Se foi você, não precisa fazer nada.`;
  const ajuda =
    'Se não foi você, peça um link de acesso na tela de entrada do painel, crie outra senha em Configurações ' +
    'e escreva para contato@playbooklab.com.br.';
  const ok = await sendEmail(env, {
    to: email,
    subject: `A senha do seu painel foi ${acao}`,
    text: `${texto}\n\n${ajuda}`,
    html: `<!doctype html><html lang="pt-BR"><body style="margin:0;padding:16px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:520px;margin:8px auto;background:#ffffff;border-radius:12px;padding:28px">
<p style="font-size:14px;font-weight:bold;color:#0F2736;margin:0 0 18px">PlugIn</p>
<h1 style="font-size:20px;color:#0F2736;margin:0 0 12px">Senha ${acao}</h1>
<p style="font-size:15px;color:#333333;line-height:1.5;margin:0 0 12px">${texto}</p>
<p style="font-size:15px;color:#333333;line-height:1.5;margin:0">${ajuda}</p>
</div></body></html>`,
  });
  if (!ok) console.error('portal_password_email_failed');
}
