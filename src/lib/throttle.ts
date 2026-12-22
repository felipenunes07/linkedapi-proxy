// Contadores de tentativa por janela diaria (UTC) em KV, usados pelas rotas
// publicas (/hooks/*). Read-modify-write como o rate limit: overshoot leve sob
// concorrencia e aceitavel, o teto e protecao de custo/abuso, nao contagem
// exata. TTL de 2 dias cobre a janela e deixa o KV limpar sozinho.

const ATTEMPT_TTL_SECONDS = 2 * 24 * 60 * 60;

export function attemptKey(scope: string, id: string): string {
  const day = new Date().toISOString().slice(0, 10);
  return `throttle:${scope}:${id}:${day}`;
}

// O KV aceita cerca de 1 gravacao por segundo na mesma chave e lanca acima
// disso. Devolve a contagem lida e se ela ficou gravada.
async function incrementa(
  kv: KVNamespace,
  key: string,
): Promise<{ contagem: number; gravou: boolean }> {
  const contagem = Number((await kv.get(key)) ?? '0') + 1;
  try {
    await kv.put(key, String(contagem), { expirationTtl: ATTEMPT_TTL_SECONDS });
    return { contagem, gravou: true };
  } catch {
    // So o escopo: a chave inteira carrega IP ou hash de e-mail.
    console.error(`throttle_not_recorded: ${key.split(':')[1]}`);
    return { contagem, gravou: false };
  }
}

// Tentativa que precisa ser contada (login, compra, criar chave). Sem gravar,
// barra: uma rajada em paralelo passaria inteira sem gastar o teto.
export async function bumpAttempts(kv: KVNamespace, key: string): Promise<number> {
  const { contagem, gravou } = await incrementa(kv, key);
  return gravou ? contagem : Infinity;
}

// Volume de chamadas legitimas que chegam juntas (abrir o painel, webhook de
// pagamento). Sem gravar, segue: a contagem fica um pouco menor na rajada.
export async function bumpVolume(kv: KVNamespace, key: string): Promise<number> {
  return (await incrementa(kv, key)).contagem;
}
