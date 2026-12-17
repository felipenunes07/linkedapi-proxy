import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../src/types';

// Status de uma conta que volta a funcionar (sessao restabelecida ou
// reconexao). Auditoria 2026-12-17: assinatura cancelada com o periodo pago
// vencido voltava `active`, e o cliente usava de graca ate a faxina seguinte.

let linhas: Array<Record<string, unknown>> = [];
vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(async () => linhas),
}));

import { statusAoReativar } from '../src/lib/billing';

const env = {} as Env;
const daqui = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString();

beforeEach(() => {
  linhas = [];
});

describe('statusAoReativar', () => {
  it('em dia: active', async () => {
    linhas = [{ status: 'active', access_until: daqui(20) }];
    expect(await statusAoReativar(env, 't')).toBe('active');
  });
  it('sem vinculo de cobranca (tenant do operador): active', async () => {
    expect(await statusAoReativar(env, 't')).toBe('active');
  });
  it('em atraso: paused', async () => {
    linhas = [{ status: 'overdue', access_until: daqui(20) }];
    expect(await statusAoReativar(env, 't')).toBe('paused');
  });
  it('cancelada dentro do periodo pago: active', async () => {
    linhas = [{ status: 'canceled', access_until: daqui(5) }];
    expect(await statusAoReativar(env, 't')).toBe('active');
  });
  it('cancelada com o periodo pago vencido: paused', async () => {
    linhas = [{ status: 'canceled', access_until: daqui(-1) }];
    expect(await statusAoReativar(env, 't')).toBe('paused');
  });
  it('cancelada sem periodo pago (nunca pagou): paused', async () => {
    linhas = [{ status: 'canceled', access_until: null }];
    expect(await statusAoReativar(env, 't')).toBe('paused');
  });
});
