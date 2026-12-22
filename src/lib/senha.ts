import type { Env } from '../types';
import { supabaseRpc, supabaseRpcSelect, supabaseSelect, supabaseUpdate } from './supabase';
import { assinaturaValendo } from './billing';
import { sendEmail } from './email';
import { hashApiKey } from './hash';
import { createPortalToken, tenantsDoGrupo } from './portal';

// Senha opcional do painel (F2.48). Uma por GRUPO de assentos. O bcrypt roda no
// banco (migration 0023); daqui sai so o SHA-256, nunca a senha.

export const SENHA_MIN = 10;
export const SENHA_MAX = 128;
const MAX_TENTATIVAS_POR_GRUPO = 50;

// O prefixo impede testar aqui SHA-256 de senhas vazadas de outros sites.
function digest(senha: string): Promise<string> {
  return hashApiKey(`plugin-painel:${senha.normalize('NFKC')}`);
}

export function senhaAceitavel(senha: unknown, email: string | null): senha is string {
  if (typeof senha !== 'string' || senha.length < SENHA_MIN || senha.length > SENHA_MAX) {
    return false;
  }
  return new Set(senha).size >= 4 && senha.trim().toLowerCase() !== email;
}

// Versao da senha gravada, ou null se o grupo ainda nao tem uma.
export async function versaoDaSenha(env: Env, groupId: string): Promise<string | null> {
  const rows = await supabaseSelect<{ updated_at: string }>(env, 'portal_passwords', {
    group_id: `eq.${groupId}`,
    select: 'updated_at',
    limit: '1',
  });
  return rows[0]?.updated_at ?? null;
}

// Conta a tentativa e confere. Devolve a versao da senha se confere.
export async function conferirSenha(
  env: Env,
  groupId: string,
  senha: string,
): Promise<string | null> {
  const [r] = await supabaseRpcSelect<{ version: string | null }>(env, 'check_portal_password', {
    p_group: groupId,
    p_digest: await digest(senha),
    p_max: MAX_TENTATIVAS_POR_GRUPO,
  });
  return r?.version ?? null;
}

export async function gravarSenha(env: Env, groupId: string, senha: string): Promise<void> {
  await supabaseRpc(env, 'set_portal_password', { p_group: groupId, p_digest: await digest(senha) });
}

// E-mail de quem abriu o grupo (o assento mais antigo). So o link enviado a ELE
// prova a posse da senha: cada assento novo leva o e-mail que se digitar no
// checkout, entao com uma sessao roubada bastava comprar um para "verificar".
export async function emailDoDono(env: Env, tenantId: string): Promise<string | null> {
  const [primeiro] = await tenantsDoGrupo(env, tenantId);
  if (!primeiro) return null;
  const rows = await supabaseSelect<{ contact_email: string | null }>(env, 'tenants', {
    id: `eq.${primeiro.id}`,
    select: 'contact_email',
    limit: '1',
  });
  return rows[0]?.contact_email ?? null;
}

interface CandidatoRow {
  tenant_id: string;
  group_id: string;
  status: string;
  access_until: string | null;
}

const GRUPO_INEXISTENTE = '00000000-0000-0000-0000-000000000000';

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
    // Mesmo custo de uma conta real, para o tempo nao denunciar.
    await conferirSenha(env, GRUPO_INEXISTENTE, senha);
    return null;
  }
  for (const c of porGrupo.values()) {
    const versao = await conferirSenha(env, c.group_id, senha);
    if (!versao) continue;
    const sessao = await createPortalToken(env, c.tenant_id);
    if ((await versaoDaSenha(env, c.group_id)) === versao) return sessao;
    // A senha foi trocada enquanto entravamos: a troca ja derrubou as sessoes
    // antigas, e esta nasceu depois dela.
    await supabaseUpdate(
      env,
      'portal_tokens',
      { token_hash: `eq.${await hashApiKey(sessao.token)}` },
      { status: 'revoked' },
    );
    return null;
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
