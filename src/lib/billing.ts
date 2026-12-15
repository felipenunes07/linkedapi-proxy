import type { Env } from '../types';
import { supabaseSelect, supabaseUpdate } from './supabase';

// Status que uma conta LinkedIn assume quando volta a funcionar (sessao
// restabelecida na origem ou reconexao pelo wizard). Review F2.25, #3: a pausa
// por inadimplencia so alcanca contas `active`; uma conta que estava
// desconectada no dia do atraso escaparia dela ao reconectar. Assinatura em
// atraso = `paused`. Sem vinculo de cobranca (tenant do operador) ou em dia =
// `active`.
export async function statusAoReativar(env: Env, tenantId: string): Promise<'active' | 'paused'> {
  const rows = await supabaseSelect<{ status: string }>(env, 'billing_subscriptions', {
    tenant_id: `eq.${tenantId}`,
    select: 'status',
    limit: '1',
  });
  return rows[0]?.status === 'overdue' ? 'paused' : 'active';
}

// O que um evento de cobranca faz com o acesso, seja qual for o gateway. Cada
// webhook (Asaas em /hooks/billing, Cakto em /hooks/cakto) traduz o proprio
// evento para um destes e chama aplicarEfeitoDeAcesso: e o que garante que os
// dois levam ao MESMO estado.
//   pago       assinatura ativa, conta despausada, acesso ate vencimento+ciclo;
//   atrasado   assinatura em atraso, conta pausada (nunca apagada);
//   cancelado  para de renovar; a conta serve ate o fim do periodo pago e a
//              faxina pausa quando access_until vencer.
export type EfeitoDeAcesso =
  | { tipo: 'pago'; vencimento: string | null }
  | { tipo: 'atrasado' }
  | { tipo: 'cancelado' };

// Folga do ciclo mensal: vencimento pago + isto = ate quando a conta serve.
// Dois dias a mais do que o mes cheio, para o cliente nunca perder acesso por
// causa da fila do gateway ou de fim de semana.
const CICLO_COM_FOLGA_MS = 33 * 24 * 60 * 60 * 1000;

export async function aplicarEfeitoDeAcesso(
  env: Env,
  tenantId: string,
  efeito: EfeitoDeAcesso,
): Promise<void> {
  const agora = new Date().toISOString();
  if (efeito.tipo === 'cancelado') {
    // Vinculo ja cancelado nao e reescrito (evento reentregue).
    await supabaseUpdate(
      env,
      'billing_subscriptions',
      { tenant_id: `eq.${tenantId}`, status: 'neq.canceled' },
      { status: 'canceled', updated_at: agora },
    );
    return;
  }

  if (efeito.tipo === 'atrasado') {
    await supabaseUpdate(
      env,
      'billing_subscriptions',
      { tenant_id: `eq.${tenantId}` },
      { status: 'overdue', updated_at: agora },
    );
    // Regra do PRD: inadimplencia PAUSA (nunca deleta). Pausa nao e tocada
    // pelo hook de status de sessao nem pela reconexao.
    await supabaseUpdate(
      env,
      'connected_accounts',
      { tenant_id: `eq.${tenantId}`, status: 'eq.active' },
      { status: 'paused' },
    );
    return;
  }

  const acessoAte = new Date(
    (Date.parse(efeito.vencimento ?? '') || Date.now()) + CICLO_COM_FOLGA_MS,
  ).toISOString();
  await supabaseUpdate(
    env,
    'billing_subscriptions',
    { tenant_id: `eq.${tenantId}` },
    { status: 'active', updated_at: agora, access_until: acessoAte },
  );
  await supabaseUpdate(
    env,
    'connected_accounts',
    { tenant_id: `eq.${tenantId}`, status: 'eq.paused' },
    { status: 'active' },
  );
}
