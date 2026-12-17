import { afterEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';
import { processarCarencia } from '../src/lib/carencia';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('repete a entrega falha, envia uma vez por dia e para no vencimento', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const fim = '2027-02-06T00:00:00Z';
  let entregue = 0;
  const chaves: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith('pause_expired_cakto_accounts')) return new Response(null, {status: 204});
    if (url.hostname === 'api.resend.com') {
      chaves.push(new Headers(init?.headers).get('Idempotency-Key')!);
      expect(JSON.parse(String(init?.body)).text).toContain('https://assinatura.cakto.com.br/');
      return new Response(null, {status: chaves.length === 1 ? 503 : 200});
    }
    if (init?.method === 'PATCH') {
      entregue = JSON.parse(String(init.body)).reminder_day;
      return Response.json([]);
    }
    if (url.pathname.endsWith('/tenants')) return Response.json([{contact_email: 'teste@example.com'}]);
    return Response.json([{tenant_id: 't', grace_until: fim, reminder_day: entregue}]);
  });
  const env = { SUPABASE_URL: 'https://db.example.com', RESEND_API_KEY: 'teste', EMAIL_FROM: 'teste@example.com' } as Env;
  for (let dia = 1; dia <= 6; dia++) {
    vi.setSystemTime(new Date(`2027-02-0${dia}T00:00:00Z`));
    await processarCarencia(env);
    await processarCarencia(env);
  }
  expect(chaves).toHaveLength(6);
  expect(chaves[0]).toBe(chaves[1]);
  expect(new Set(chaves).size).toBe(5);
  expect(entregue).toBe(5);
});
