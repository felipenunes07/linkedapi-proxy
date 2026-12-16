import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../src/types';

// Vaga presa: quem cancelou fica com a conta pausada para sempre e continua
// ocupando uma das vagas da conta-mestra (a origem cobra por conta conectada).
// Regra: 30 dias depois do fim do periodo pago, a conta sai da origem e do
// nosso banco e a vaga volta. Na duvida (origem com erro, conta repetida em
// outro tenant), NAO apaga nada.

let cancelados: Array<Record<string, unknown>> = [];
let contasDoTenant: Record<string, Array<Record<string, unknown>>> = {};
let donosDaConta: Record<string, Array<Record<string, unknown>>> = {};
let selects: Array<{ tabela: string; filtros: Record<string, string> }> = [];
let apagadasNoBanco: Array<Record<string, string>> = [];
let apagadasNaOrigem: string[] = [];
let statusOrigem = 200;
let statusPorConta: Record<string, number> = {};

vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(async (_env: Env, tabela: string, filtros: Record<string, string>) => {
    selects.push({ tabela, filtros });
    if (tabela === 'billing_subscriptions') return cancelados;
    if (filtros.tenant_id) {
      // in.(a,b): devolve as contas de todos os tenants pedidos, ate o limit.
      const ids = filtros.tenant_id.replace(/^in\.\(|\)$/g, '').split(',');
      const todas = ids.flatMap((t) =>
        (contasDoTenant[t] ?? []).map((c) => ({ tenant_id: t, ...c })),
      );
      return filtros.limit ? todas.slice(0, Number(filtros.limit)) : todas;
    }
    if (filtros.unipile_account_id) return donosDaConta[filtros.unipile_account_id.slice(3)] ?? [];
    return [];
  }),
  supabaseUpdate: vi.fn(async () => []),
  supabaseDelete: vi.fn(async (_env: Env, _tabela: string, filtros: Record<string, string>) => {
    apagadasNoBanco.push(filtros);
  }),
}));

vi.mock('../src/lib/unipile', () => ({
  listAccounts: vi.fn(),
  deleteAccount: vi.fn(async (_env: Env, id: string) => {
    if (statusOrigem === 0) throw new Error('rede');
    const status = statusPorConta[id] ?? statusOrigem;
    if (status < 300) apagadasNaOrigem.push(id);
    return { ok: status < 300, status } as Response;
  }),
}));

vi.mock('../src/lib/asaas', () => ({
  cancelCardCheckout: vi.fn(),
  listPayments: vi.fn(),
  pixAutomaticAuthorizationStatus: vi.fn(),
  cancelPixAutomaticAuthorization: vi.fn(),
}));

import { CARENCIA_VAGA_MS, liberarVagasDeCancelados } from '../src/lib/limpeza';

const env = {} as Env;
const DIA = 24 * 60 * 60 * 1000;

describe('vaga de quem cancelou volta 30 dias depois do periodo pago', () => {
  beforeEach(() => {
    cancelados = [{ tenant_id: 'tA' }];
    contasDoTenant = { tA: [{ id: 'row1', unipile_account_id: 'acc1' }] };
    donosDaConta = { acc1: [{ tenant_id: 'tA' }] };
    selects = [];
    apagadasNoBanco = [];
    apagadasNaOrigem = [];
    statusOrigem = 200;
    statusPorConta = {};
  });

  it('so busca assinaturas canceladas cujo periodo pago acabou ha mais de 30 dias', async () => {
    const antes = Date.now();
    await liberarVagasDeCancelados(env);
    const busca = selects.find((s) => s.tabela === 'billing_subscriptions')!;
    expect(busca.filtros.status).toBe('eq.canceled');
    const limite = Date.parse(busca.filtros.access_until!.slice(3));
    expect(busca.filtros.access_until!.startsWith('lt.')).toBe(true);
    expect(CARENCIA_VAGA_MS).toBe(30 * DIA);
    expect(limite).toBeLessThanOrEqual(antes - 30 * DIA + 1000);
    expect(limite).toBeGreaterThan(antes - 31 * DIA);
    // Os cancelados mais recentes primeiro: os antigos ja liberados ficam no
    // fim e nao tomam o lugar de ninguem.
    expect(busca.filtros.order).toBe('access_until.desc');
  });

  it('tira a conta da origem e depois do banco, e conta a vaga liberada', async () => {
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(apagadasNaOrigem).toEqual(['acc1']);
    expect(apagadasNoBanco).toEqual([{ id: 'eq.row1', tenant_id: 'eq.tA' }]);
  });

  it('tenant ja liberado (sem conta) nao trava a fila dos que ainda tem conta', async () => {
    cancelados = [{ tenant_id: 'tVelho1' }, { tenant_id: 'tVelho2' }, { tenant_id: 'tA' }];
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(apagadasNaOrigem).toEqual(['acc1']);
  });

  it('contas compartilhadas nao gastam o lote: a seguinte e liberada', async () => {
    cancelados = [{ tenant_id: 'tA' }];
    contasDoTenant = {
      tA: [
        { id: 'r1', unipile_account_id: 'c1' },
        { id: 'r2', unipile_account_id: 'c2' },
        { id: 'r3', unipile_account_id: 'acc1' },
      ],
    };
    donosDaConta = {
      c1: [{ tenant_id: 'tA' }, { tenant_id: 'tX' }],
      c2: [{ tenant_id: 'tA' }, { tenant_id: 'tY' }],
      acc1: [{ tenant_id: 'tA' }],
    };
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(apagadasNaOrigem).toEqual(['acc1']);
  });

  it('conta que a origem sempre recusa nao trava a fila nas proximas horas', async () => {
    cancelados = [{ tenant_id: 'tA' }];
    contasDoTenant = {
      tA: ['f1', 'f2', 'f3', 'acc1'].map((c) => ({ id: `r_${c}`, unipile_account_id: c })),
    };
    donosDaConta = Object.fromEntries(
      ['f1', 'f2', 'f3', 'acc1'].map((c) => [c, [{ tenant_id: 'tA' }]]),
    );
    statusPorConta = { f1: 500, f2: 500, f3: 500 };
    // 20 rodadas: com a ordem sorteada, a conta boa sai em alguma delas
    // (chance de nunca sair: 1 em 2^20).
    for (let i = 0; i < 20 && apagadasNaOrigem.length === 0; i++) {
      await liberarVagasDeCancelados(env);
    }
    expect(apagadasNaOrigem).toEqual(['acc1']);
  });

  it('conta que ja nao existe na origem (404): so limpa o banco', async () => {
    statusOrigem = 404;
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(apagadasNoBanco).toHaveLength(1);
  });

  it('origem com erro: NAO apaga do banco, tenta de novo na proxima hora', async () => {
    statusOrigem = 503;
    expect(await liberarVagasDeCancelados(env)).toBe(0);
    expect(apagadasNoBanco).toHaveLength(0);
  });

  it('erro de rede: NAO apaga nada', async () => {
    statusOrigem = 0;
    expect(await liberarVagasDeCancelados(env)).toBe(0);
    expect(apagadasNoBanco).toHaveLength(0);
  });

  it('conta da origem ligada tambem a outro tenant: NAO apaga em lugar nenhum', async () => {
    donosDaConta = { acc1: [{ tenant_id: 'tA' }, { tenant_id: 'tOutro' }] };
    expect(await liberarVagasDeCancelados(env)).toBe(0);
    expect(apagadasNaOrigem).toHaveLength(0);
    expect(apagadasNoBanco).toHaveLength(0);
  });

  it('lote pequeno: no maximo 2 chamadas a origem por rodada (o cron divide 50 subrequests)', async () => {
    contasDoTenant = {
      tA: ['a', 'b', 'c', 'd'].map((c) => ({ id: `r_${c}`, unipile_account_id: c })),
    };
    donosDaConta = Object.fromEntries(['a', 'b', 'c', 'd'].map((c) => [c, [{ tenant_id: 'tA' }]]));
    expect(await liberarVagasDeCancelados(env)).toBe(2);
    expect(selects.length).toBeLessThanOrEqual(2 + 6);
  });
});
