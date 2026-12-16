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
  unipileJson: vi.fn(async (_env: Env, metodo: string, caminho: string) => {
    if (statusOrigem === 0) throw new Error('rede');
    if (metodo === 'DELETE') apagadasNaOrigem.push(caminho);
    return { ok: statusOrigem < 300, status: statusOrigem } as Response;
  }),
}));

vi.mock('../src/lib/asaas', () => ({
  cancelCardCheckout: vi.fn(),
  listPayments: vi.fn(),
  pixAutomaticAuthorizationStatus: vi.fn(),
  cancelPixAutomaticAuthorization: vi.fn(),
}));

import { liberarVagasDeCancelados } from '../src/lib/limpeza';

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
  });

  it('so busca assinaturas canceladas cujo periodo pago acabou ha mais de 30 dias', async () => {
    const antes = Date.now();
    await liberarVagasDeCancelados(env);
    const busca = selects.find((s) => s.tabela === 'billing_subscriptions')!;
    expect(busca.filtros.status).toBe('eq.canceled');
    const limite = Date.parse(busca.filtros.access_until!.slice(3));
    expect(busca.filtros.access_until!.startsWith('lt.')).toBe(true);
    expect(limite).toBeLessThanOrEqual(antes - 30 * DIA + 1000);
    expect(limite).toBeGreaterThan(antes - 31 * DIA);
  });

  it('tira a conta da origem e depois do banco, e conta a vaga liberada', async () => {
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(apagadasNaOrigem).toEqual(['/accounts/acc1']);
    expect(apagadasNoBanco).toEqual([{ id: 'eq.row1', tenant_id: 'eq.tA' }]);
  });

  it('tenant ja liberado (sem conta) nao trava a fila dos que ainda tem conta', async () => {
    cancelados = [{ tenant_id: 'tVelho1' }, { tenant_id: 'tVelho2' }, { tenant_id: 'tA' }];
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(apagadasNaOrigem).toEqual(['/accounts/acc1']);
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

  it('lote pequeno: o cron divide 50 subrequests com os outros jobs', async () => {
    await liberarVagasDeCancelados(env);
    const contas = selects.find(
      (s) => s.tabela === 'connected_accounts' && s.filtros.tenant_id?.startsWith('in.'),
    )!;
    expect(Number(contas.filtros.limit)).toBeLessThanOrEqual(2);
  });

  it('id da conta com caractere especial vai codificado na URL da origem', async () => {
    contasDoTenant = { tA: [{ id: 'row1', unipile_account_id: 'a/b?c' }] };
    donosDaConta = { 'a/b?c': [{ tenant_id: 'tA' }] };
    await liberarVagasDeCancelados(env);
    expect(apagadasNaOrigem).toEqual(['/accounts/a%2Fb%3Fc']);
  });
});
