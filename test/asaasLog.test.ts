import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCustomer } from '../src/lib/asaas';
import type { Env } from '../src/types';

// Auditoria 2026-12-17 (B17): o log de recusa do Asaas grava a `description`
// do erro, texto livre que pode ecoar o dado do cliente. So passavam a limpo
// numeros de 12 digitos ou mais: CPF (11), CPF formatado, CNPJ formatado,
// telefone e e-mail iam inteiros para o log.
const env = { ASAAS_API_KEY: '$aact_teste', ASAAS_BASE_URL: 'https://asaas.teste/v3' } as unknown as Env;

async function logDaRecusa(description: string): Promise<string> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify({ errors: [{ code: 'invalid_cpfCnpj', description }] }), {
        status: 400,
      }),
    ),
  );
  const erro = vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(
    createCustomer(env, {
      name: 'Fulana',
      email: 'fulana@exemplo.com',
      cpfCnpj: '52998224725',
      externalReference: 't1',
      notificationsEnabled: false,
    }),
  ).rejects.toThrow('asaas_customer_failed:400');
  return erro.mock.calls.map((a) => a.join(' ')).join('\n');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('log de recusa do Asaas', () => {
  it.each([
    ['CPF sem formatacao', 'O CPF 52998224725 e invalido', '52998224725'],
    ['CPF formatado', 'O CPF 529.982.247-25 e invalido', '529.982.247-25'],
    ['CNPJ formatado', 'O CNPJ 11.222.333/0001-81 ja existe', '11.222.333/0001-81'],
    ['telefone', 'Telefone (11) 98765-4321 invalido', '98765-4321'],
    ['e-mail', 'O e-mail fulana@exemplo.com ja esta em uso', 'fulana@exemplo.com'],
  ])('%s nao vai para o log', async (_nome, description, dado) => {
    const log = await logDaRecusa(description);
    expect(log).toContain('asaas_customer_rejected');
    expect(log).not.toContain(dado);
  });

  it('o codigo e o texto sem dado pessoal continuam no log', async () => {
    const log = await logDaRecusa('Nome do cliente obrigatorio');
    expect(log).toContain('invalid_cpfCnpj: Nome do cliente obrigatorio');
  });
});
