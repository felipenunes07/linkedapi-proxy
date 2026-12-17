import type { Env } from '../types';
import { cancelSubscription, cancelPixAutomaticAuthorization, getSubscription } from './asaas';
import * as cakto from './cakto';

// Camada de provedor de pagamento. Duas perguntas, duas respostas:
//
//   Quem VENDE?   configuracao (PAYMENT_PROVIDER). Vale so para checkout novo.
//   Quem COBRA um vinculo existente?   a coluna `provider` do vinculo.
//
// Separadas de proposito: trocar o provedor de venda nao migra ninguem. Quem
// assinou pelo Asaas segue sendo cobrado, cancelado e consultado no Asaas.

export type NomeProvedor = 'asaas' | 'cakto';

// O que o painel e o checkout precisam de um vinculo, seja qual for o gateway.
export interface VinculoCobranca {
  provider?: string | null;
  status?: string | null;
  asaas_subscription_id?: string | null;
  asaas_authorization_id?: string | null;
  cakto_subscription_id?: string | null;
}

export interface ProvedorPagamento {
  // Pode abrir checkout novo (credencial e configuracao completas).
  vendaConfigurada(env: Env): boolean;
  // Desliga tudo o que cobraria de novo. true so com o gateway confirmando,
  // ou quando nao ha nada do lado dele para desligar (vinculo `pending`, que
  // nunca recebeu pagamento). Auditoria 2026-12-17 (B9): vinculo ja pago sem
  // o id gravado seguiria cobrando com o painel dizendo "cancelada"; ai volta
  // false e o operador cancela no gateway.
  cancelarRenovacao(env: Env, v: VinculoCobranca): Promise<boolean>;
  // Data 'YYYY-MM-DD' da proxima cobranca, ou null se nao souber.
  proximaCobranca(env: Env, v: VinculoCobranca): Promise<string | null>;
}

const asaas: ProvedorPagamento = {
  vendaConfigurada: (env) => Boolean(env.ASAAS_API_KEY),
  async cancelarRenovacao(env, v) {
    // No Pix Automatico ha a assinatura E a autorizacao que o banco guarda.
    let desligou = false;
    if (v.asaas_subscription_id) {
      desligou = await cancelSubscription(env, v.asaas_subscription_id).catch(() => false);
    }
    if (v.asaas_authorization_id) {
      const fim = await cancelPixAutomaticAuthorization(env, v.asaas_authorization_id).catch(
        () => false,
      );
      desligou = desligou || fim;
    }
    return (
      desligou ||
      (!v.asaas_subscription_id && !v.asaas_authorization_id && v.status === 'pending')
    );
  },
  async proximaCobranca(env, v) {
    if (!v.asaas_subscription_id) return null;
    const assinatura = await getSubscription(env, v.asaas_subscription_id).catch(() => null);
    return assinatura?.nextDueDate ?? null;
  },
};

const caktoProvedor: ProvedorPagamento = {
  vendaConfigurada: cakto.caktoVendaConfigurada,
  async cancelarRenovacao(env, v) {
    if (!v.cakto_subscription_id) return v.status === 'pending';
    return cakto.cancelarAssinatura(env, v.cakto_subscription_id).catch(() => false);
  },
  async proximaCobranca(env, v) {
    if (!v.cakto_subscription_id) return null;
    return cakto.proximaCobranca(env, v.cakto_subscription_id).catch(() => null);
  },
};

export const PROVEDORES: Record<NomeProvedor, ProvedorPagamento> = {
  asaas,
  cakto: caktoProvedor,
};

function nomeValido(valor: string): valor is NomeProvedor {
  return Object.hasOwn(PROVEDORES, valor);
}

// Sem a variavel, o Asaas (o que esta em producao). Valor que nao conhecemos
// NAO cai no padrao: null desliga o checkout, para um erro de digitacao na
// configuracao nunca vender pelo gateway errado.
export function provedorDeVenda(env: Env): NomeProvedor | null {
  const valor = (env.PAYMENT_PROVIDER ?? 'asaas').trim().toLowerCase();
  return nomeValido(valor) ? valor : null;
}

// Vinculo sem `provider` e anterior a esta coluna: Asaas.
export function provedorDoVinculo(v: VinculoCobranca): ProvedorPagamento {
  return PROVEDORES[v.provider && nomeValido(v.provider) ? v.provider : 'asaas'];
}
