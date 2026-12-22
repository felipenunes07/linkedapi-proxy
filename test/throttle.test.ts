import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attemptKey, bumpAttempts, bumpVolume } from '../src/lib/throttle';
import { recordUsage } from '../src/middleware/rateLimit';
import app from '../src/index';
import type { Env } from '../src/types';
import { memoryKV } from './helpers';

// O KV aceita ~1 gravacao por segundo na MESMA chave e lanca 429 acima disso
// (visto em producao em 2026-12-22). `falhas` = quantas gravacoes recusar.
function kvQueRecusa(falhas = Infinity): KVNamespace {
  const kv = memoryKV();
  const put = kv.put.bind(kv) as (k: string, v: string) => Promise<void>;
  let restam = falhas;
  kv.put = (async (k: string, v: string) => {
    if (restam > 0) {
      restam -= 1;
      throw new Error('KV PUT failed: 429 Too Many Requests');
    }
    await put(k, v);
  }) as KVNamespace['put'];
  return kv;
}

describe('contadores com o KV recusando a gravacao', () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    log = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
    vi.useRealTimers();
  });

  it('contador de volume segue com a contagem lida, sem logar o IP', async () => {
    expect(await bumpVolume(kvQueRecusa(), attemptKey('portal-ip', '203.0.113.9'))).toBe(1);
    expect(JSON.stringify(log.mock.calls)).toContain('portal-ip');
    expect(JSON.stringify(log.mock.calls)).not.toContain('203.0.113.9');
  });

  it('contador de tentativa barra em vez de liberar sem contar', async () => {
    expect(await bumpAttempts(kvQueRecusa(), attemptKey('portal-login-email', 'x'))).toBe(Infinity);
  });

  it('painel: rajada do mesmo IP nao vira 500', async () => {
    const env = { RATE_LIMIT: kvQueRecusa() } as unknown as Env;
    const res = await app.request('/portal/status', {}, env);
    expect([res.status, await res.json()]).toEqual([401, { error: 'missing_portal_token' }]);
  });

  it('login por senha: rajada recebe 429, nunca uma tentativa de graca', async () => {
    const env = {
      RATE_LIMIT: kvQueRecusa(),
      PORTAL_URL: 'https://site.example/painel.html',
    } as unknown as Env;
    const res = await app.request(
      '/portal/password-login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://www.pluginapi.com.br' },
        body: JSON.stringify({ email: 'a@example.com', password: 'senha-qualquer-1' }),
      },
      env,
    );
    expect([res.status, await res.json()]).toEqual([429, { error: 'rate_limited' }]);
  });

  it('uso: tenta de novo e conta', async () => {
    vi.useFakeTimers();
    const kv = kvQueRecusa(1);
    const gravou = vi.spyOn(kv, 'put');
    const p = recordUsage(kv, 'tA', 'messages');
    await vi.runAllTimersAsync();
    await p;
    expect(gravou).toHaveBeenCalledTimes(2);
    expect(await kv.get(String(gravou.mock.calls[1]![0]))).toBe('1');
  });

  it('uso: a mensagem ja saiu, entao falha persistente nao derruba a resposta', async () => {
    vi.useFakeTimers();
    const p = recordUsage(kvQueRecusa(), 'tA', 'messages');
    await vi.runAllTimersAsync();
    await expect(p).resolves.toBeUndefined();
    expect(JSON.stringify(log.mock.calls)).toContain('usage_not_recorded');
  });
});
