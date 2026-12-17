import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../src/types';

// Fim do periodo pago de quem cancelou (F2.37), auditoria de 2026-12-17: a
// faxina pegava 20 linhas `canceled` vencidas sem ordem e sem excluir quem ja
// tinha sido pausado. Com 20 clientes antigos ja encerrados no banco, o 21o
// que cancelasse nunca entrava no lote e usava de graca para sempre.

type Linha = Record<string, unknown>;
let billing: Linha[] = [];
let contas: Linha[] = [];

function casa(linha: Linha, filtros: Record<string, string>): boolean {
  for (const [campo, regra] of Object.entries(filtros)) {
    if (['select', 'limit', 'order'].includes(campo)) continue;
    const [op, ...resto] = regra.split('.');
    const valor = resto.join('.');
    const atual = linha[campo];
    if (op === 'eq' && String(atual) !== valor) return false;
    if (op === 'in' && !valor.replace(/^\(|\)$/g, '').split(',').includes(String(atual))) return false;
    if (op === 'lt' && !(atual !== null && atual !== undefined && String(atual) < valor)) return false;
  }
  return true;
}

vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(async (_env: Env, tabela: string, filtros: Record<string, string>) => {
    const fonte = tabela === 'billing_subscriptions' ? billing : tabela === 'connected_accounts' ? contas : [];
    const achados = fonte.filter((l) => casa(l, filtros));
    // Como o PostgREST: sem `order`, a ordem e a de insercao.
    return filtros.limit ? achados.slice(0, Number(filtros.limit)) : achados;
  }),
  supabaseUpdate: vi.fn(async (_env: Env, tabela: string, filtros: Record<string, string>, patch: Linha) => {
    const fonte = tabela === 'connected_accounts' ? contas : tabela === 'billing_subscriptions' ? billing : [];
    const alvo = fonte.filter((l) => casa(l, filtros));
    for (const l of alvo) Object.assign(l, patch);
    return alvo.map((l) => ({ id: l.id }));
  }),
  supabaseDelete: vi.fn(async () => undefined),
}));

import { pausarAcessosVencidos } from '../src/lib/limpeza';

const env = {} as Env;
const ONTEM = new Date(Date.now() - 86_400_000).toISOString();
const AMANHA = new Date(Date.now() + 86_400_000).toISOString();

beforeEach(() => {
  billing = [];
  contas = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('pausarAcessosVencidos', () => {
  it('pausa quem cancelou e teve o periodo pago vencido', async () => {
    billing.push({ tenant_id: 't1', status: 'canceled', access_until: ONTEM });
    contas.push({ id: 'c1', tenant_id: 't1', status: 'active' });
    expect(await pausarAcessosVencidos(env)).toBe(1);
    expect(contas[0]?.status).toBe('paused');
  });

  it('nao pausa quem cancelou mas ainda esta no periodo pago', async () => {
    billing.push({ tenant_id: 't1', status: 'canceled', access_until: AMANHA });
    contas.push({ id: 'c1', tenant_id: 't1', status: 'active' });
    expect(await pausarAcessosVencidos(env)).toBe(0);
    expect(contas[0]?.status).toBe('active');
  });

  it('o 21o cancelado vencido e pausado mesmo com 20 antigos ja encerrados no banco', async () => {
    for (let i = 0; i < 25; i++) {
      billing.push({ tenant_id: `velho${i}`, status: 'canceled', access_until: ONTEM });
      contas.push({ id: `cv${i}`, tenant_id: `velho${i}`, status: 'paused' });
    }
    billing.push({ tenant_id: 'novo', status: 'canceled', access_until: ONTEM });
    contas.push({ id: 'cn', tenant_id: 'novo', status: 'active' });

    expect(await pausarAcessosVencidos(env)).toBe(1);
    expect(contas.find((c) => c.id === 'cn')?.status).toBe('paused');
  });

  it('nao toca assinatura ativa', async () => {
    billing.push({ tenant_id: 't1', status: 'active', access_until: ONTEM });
    contas.push({ id: 'c1', tenant_id: 't1', status: 'active' });
    expect(await pausarAcessosVencidos(env)).toBe(0);
    expect(contas[0]?.status).toBe('active');
  });
});
