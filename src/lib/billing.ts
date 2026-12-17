import type { Env } from '../types';
import { supabaseSelect, supabaseUpdate } from './supabase';

// Assinatura que ainda da direito de uso: em dia, ou cancelada mas dentro do
// periodo ja pago (termos, item 6: cancelar nao corta o mes pago). Regra unica
// para o painel e para a reconexao (auditoria 2026-12-17).
export const CAKTO_PAYMENT_PORTAL = 'https://assinatura.cakto.com.br/';
export const DIA_MS = 86400000;

export function assinaturaValendo(
  linha: { status?: string | null; access_until?: string | null; grace_until?: string | null } | undefined,
  agora = Date.now(),
): boolean {
  if (!linha) return false;
  if (linha.status === 'active') return true;
  if (linha.status === 'overdue') return Date.parse(linha.grace_until ?? '') > agora;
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
  const rows = await supabaseSelect<{ status: string; access_until?: string | null; grace_until?: string | null }>(
    env,
    'billing_subscriptions',
    { tenant_id: `eq.${tenantId}`, select: 'status,access_until,grace_until', limit: '1' },
  );
  const linha = rows[0];
  if (!linha) return 'active';
  if (linha.status === 'overdue' && !assinaturaValendo(linha)) return 'paused';
  if (linha.status === 'canceled' && !assinaturaValendo(linha)) return 'paused';
  return 'active';
}

// O que um evento de cobranca faz com o acesso, seja qual for o gateway. Cada
// webhook (Asaas em /hooks/billing, Cakto em /hooks/cakto) traduz o proprio
// evento para um destes e chama aplicarEfeitoDeAcesso: e o que garante que os
// dois levam ao MESMO estado.
//   pago       assinatura ativa, conta despausada, acesso ate vencimento+ciclo;
//   atrasado   assinatura em atraso, conta pausada (nunca apagada);
//   estornado  dinheiro devolvido ou contestado: como o atraso, e numa
//              assinatura ja cancelada encerra o acesso na hora;
//   cancelado  para de renovar; a conta serve ate o fim do periodo pago e a
//              faxina pausa quando access_until vencer.
export type EfeitoDeAcesso =
  | { tipo: 'pago'; vencimento: string | null; pagoEm?: string | null }
  | { tipo: 'atrasado' }
  | { tipo: 'renovacao_pendente'; vencimento: string | null }
  | { tipo: 'estornado' }
  | { tipo: 'cancelado' };

// O vinculo como esta no banco quando o evento chega.
export interface VinculoAtual {
  grace_until?: string | null;
  last_cakto_payment_at?: string | null;
  billing_period?: string;
  tenant_id: string;
  status?: string | null;
  access_until?: string | null;
}

// Folga do ciclo mensal: vencimento pago + isto = ate quando a conta serve.
// Dois dias a mais do que o mes cheio, para o cliente nunca perder acesso por
// causa da fila do gateway ou de fim de semana.
const CICLO_COM_FOLGA_MS = 33 * 24 * 60 * 60 * 1000;

// false = evento ignorado (nada mudou; quem chamou nao manda boas-vindas).
export async function aplicarEfeitoDeAcesso(
  env: Env,
  vinculo: VinculoAtual,
  efeito: EfeitoDeAcesso,
): Promise<boolean> {
  const tenantId = vinculo.tenant_id;
  const agora = new Date().toISOString();
  if (efeito.tipo === 'cancelado') {
    // Vinculo ja cancelado nao e reescrito (evento reentregue).
    await supabaseUpdate(
      env,
      'billing_subscriptions',
      { tenant_id: `eq.${tenantId}`, status: 'neq.canceled' },
      { status: 'canceled', updated_at: agora, grace_until: null },
    );
    return true;
  }

  // Assinatura ja cancelada (auditoria 2026-12-17). Ela nao existe mais no
  // gateway, entao nao vem cobranca nova que corrija um status errado: um
  // pagamento reentregue que a devolvesse a `active` dava acesso para sempre,
  // e um atraso velho cortava o periodo que o cliente ja pagou. Fica
  // `canceled`; so o estorno e a contestacao encerram o acesso na hora.
  if (vinculo.status === 'canceled') {
    if (efeito.tipo !== 'estornado') {
      console.error(`billing_event_after_cancel: ${tenantId}`);
      return false;
    }
    await supabaseUpdate(
      env,
      'billing_subscriptions',
      { tenant_id: `eq.${tenantId}` },
      { access_until: agora, updated_at: agora, grace_until: null },
    );
    await supabaseUpdate(
      env,
      'connected_accounts',
      { tenant_id: `eq.${tenantId}`, status: 'eq.active' },
      { status: 'paused' },
    );
    return true;
  }

  if (efeito.tipo === 'renovacao_pendente') {
    const vencimento = Date.parse(efeito.vencimento ?? '');
    const inicio = Math.min(Number.isFinite(vencimento) ? vencimento : Date.now(), Date.now());
    if (inicio <= Date.parse(vinculo.last_cakto_payment_at ?? '')) return false;
    await supabaseUpdate(env, 'billing_subscriptions',
      { tenant_id: `eq.${tenantId}`, status: 'eq.active' },
      { status: 'overdue', updated_at: agora, reminder_day: 0,
        grace_until: new Date(inicio + 5 * DIA_MS).toISOString() });
    return true;
  }
  if (efeito.tipo === 'atrasado' || efeito.tipo === 'estornado') {
    await supabaseUpdate(
      env,
      'billing_subscriptions',
      { tenant_id: `eq.${tenantId}` },
      { status: 'overdue', updated_at: agora, grace_until: null },
    );
    // Regra do PRD: inadimplencia PAUSA (nunca deleta). Pausa nao e tocada
    // pelo hook de status de sessao nem pela reconexao.
    await supabaseUpdate(
      env,
      'connected_accounts',
      { tenant_id: `eq.${tenantId}`, status: 'eq.active' },
      { status: 'paused' },
    );
    return true;
  }

  // Ate quando a conta serve. Nunca volta no tempo: confirmacao velha
  // reentregue nao encurta o periodo (B11).
  const inicio = new Date(Date.parse(efeito.vencimento ?? '') || Date.now());
  const instantePago = Date.parse(efeito.pagoEm ?? '');
  if (instantePago < Date.parse(vinculo.grace_until ?? '') - 5 * DIA_MS) return false;
  let novoAte = inicio.getTime() + CICLO_COM_FOLGA_MS;
  if (vinculo.billing_period) {
    const meses = vinculo.billing_period === 'annual' ? 12 : 1;
    const diaPago = inicio.getUTCDate();
    inicio.setUTCMonth(inicio.getUTCMonth() + meses + 1, 0);
    inicio.setUTCDate(Math.min(diaPago, inicio.getUTCDate()));
    novoAte = inicio.getTime();
  }
  const atualAte = Date.parse(vinculo.access_until ?? '') || 0;
  await supabaseUpdate(
    env,
    'billing_subscriptions',
    { tenant_id: `eq.${tenantId}` },
    {
      status: 'active',
      ...(Number.isFinite(instantePago) && instantePago > (Date.parse(vinculo.last_cakto_payment_at ?? '') || 0)
        ? { last_cakto_payment_at: new Date(instantePago).toISOString() } : {}),
      grace_until: null,
      updated_at: agora,
      ...(novoAte > atualAte ? { access_until: new Date(novoAte).toISOString() } : {}),
    },
  );
  await supabaseUpdate(
    env,
    'connected_accounts',
    { tenant_id: `eq.${tenantId}`, status: 'eq.paused' },
    { status: 'active' },
  );
  return true;
}
