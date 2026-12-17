import type { Env } from '../types';
import { supabaseSelect } from './supabase';

// Assinatura que ainda da direito de uso: em dia, ou cancelada mas dentro do
// periodo ja pago (termos, item 6: cancelar nao corta o mes pago). Regra unica
// para o painel e para a reconexao (auditoria 2026-12-17).
export function assinaturaValendo(
  linha: { status?: string | null; access_until?: string | null } | undefined,
  agora = Date.now(),
): boolean {
  if (!linha) return false;
  if (linha.status === 'active') return true;
  if (linha.status !== 'canceled') return false;
  const ate = Date.parse(linha.access_until ?? '');
  return Number.isFinite(ate) && ate > agora;
}

// Status que uma conta LinkedIn assume quando volta a funcionar (sessao
// restabelecida na origem ou reconexao pelo wizard). Review F2.25, #3: a pausa
// por inadimplencia so alcanca contas `active`; uma conta que estava
// desconectada no dia do atraso escaparia dela ao reconectar. Assinatura em
// atraso = `paused`. Cancelada com o periodo pago vencido (ou sem periodo
// pago) = `paused` (auditoria 2026-12-17). Sem vinculo de cobranca (tenant do
// operador), em dia ou cancelada ainda no periodo pago = `active`.
export async function statusAoReativar(env: Env, tenantId: string): Promise<'active' | 'paused'> {
  const rows = await supabaseSelect<{ status: string; access_until?: string | null }>(
    env,
    'billing_subscriptions',
    { tenant_id: `eq.${tenantId}`, select: 'status,access_until', limit: '1' },
  );
  const linha = rows[0];
  if (!linha) return 'active';
  if (linha.status === 'overdue') return 'paused';
  if (linha.status === 'canceled' && !assinaturaValendo(linha)) return 'paused';
  return 'active';
}
