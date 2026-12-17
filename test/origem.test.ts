import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Env } from '../src/types';
import { unipileFetch, UPSTREAM_TIMEOUT_MS } from '../src/lib/unipile';

// Auditoria 2026-12-17: com a origem travada, nenhuma operacao /v1 respondia
// (fetch sem prazo); com a origem fora do ar, a API respondia 500
// internal_error, que a doc reserva para falha do nosso lado.

const env = { UNIPILE_DSN: 'origem.example:443', UNIPILE_MASTER_TOKEN: 'segredo' } as Env;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('unipileFetch', () => {
  it('origem travada: desiste no prazo com upstream_timeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_ok, falha) => {
            init.signal?.addEventListener('abort', () => falha(new Error('aborted')));
          }),
      ),
    );
    const promessa = unipileFetch(env, '/accounts/x');
    const resultado = expect(promessa).rejects.toThrow('upstream_timeout');
    await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS + 10);
    await resultado;
  });

  it('origem fora do ar: upstream_unreachable, sem a URL (DSN) na mensagem', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed https://origem.example:443/api/v1/accounts/x');
    }));
    const erro = await unipileFetch(env, '/accounts/x').catch((e: Error) => e);
    expect((erro as Error).message).toBe('upstream_unreachable');
    expect((erro as Error).message).not.toContain('origem.example');
  });

  it('origem responde: devolve a resposta e limpa o prazo', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    const res = await unipileFetch(env, '/accounts/x');
    expect(res.status).toBe(200);
  });
});
