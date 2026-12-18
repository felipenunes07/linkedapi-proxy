import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../src/types';

// Servidor MCP (auditoria B4). Prova: protocolo (initialize, notificacao,
// metodo desconhecido), auth (Bearer ou X-API-KEY, sem chave = 401), a lista
// de ferramentas gerada da spec, e que tools/call passa pela rota de verdade:
// conta sempre da chave, nunca do argumento. Mesma estrategia dos outros
// testes: data layer e origem mockados, auth real roda.

const KEY_A = 'lk_live_key_do_tenant_A';
const KEY_B = 'lk_live_key_do_tenant_B';
const ACCT_A = 'acct-A';
const ACCT_B = 'acct-B';

import { hashApiKey } from '../src/lib/tenants';

vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(
    async (_env: Env, table: string, filters: Record<string, string>) => {
      const hashA = await hashApiKey(KEY_A);
      const hashB = await hashApiKey(KEY_B);
      if (table === 'api_keys') {
        if (filters.key_hash === `eq.${hashA}`) return [{ tenant_id: 'tA' }];
        if (filters.key_hash === `eq.${hashB}`) return [{ tenant_id: 'tB' }];
        return [];
      }
      if (table === 'tenants') {
        if (filters.id === 'eq.tA') return [{ id: 'tA' }];
        if (filters.id === 'eq.tB') return [{ id: 'tB' }];
        return [];
      }
      if (table === 'connected_accounts') {
        if (filters.tenant_id === 'eq.tA') return [{ unipile_account_id: ACCT_A }];
        if (filters.tenant_id === 'eq.tB') return [{ unipile_account_id: ACCT_B }];
        return [];
      }
      return [];
    },
  ),
}));

vi.mock('../src/lib/unipile', () => ({
  sendMessage: vi.fn(
    async () =>
      new Response(JSON.stringify({ object: 'MessageSent', message_id: 'm1', account_id: 'nao-sai' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  ),
  listChats: vi.fn(
    async () =>
      new Response(JSON.stringify({ object: 'ChatList', items: [], cursor: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  ),
}));

import app from '../src/index';
import { sendMessage, listChats } from '../src/lib/unipile';
import { memoryKV } from './helpers';
import { accountIdPublico } from '../src/lib/contas';

const env = {
  ENVIRONMENT: 'test',
  UNIPILE_DSN: 'apiX.unipile.com:0000',
  UNIPILE_MASTER_TOKEN: 'master-token-nunca-vaza',
  SUPABASE_URL: 'https://fake.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-nunca-vaza',
  RATE_LIMIT: memoryKV(),
} as Env;

type Rpc = {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};
type Resultado = { content: { type: string; text: string }[]; isError: boolean };

function postMcp(corpo: unknown, headers: Record<string, string> = { Authorization: `Bearer ${KEY_A}` }) {
  return app.request(
    '/mcp',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: typeof corpo === 'string' ? corpo : JSON.stringify(corpo),
    },
    env,
  );
}

async function rpc(method: string, params?: unknown, chave = KEY_A): Promise<Rpc> {
  const res = await postMcp({ jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${chave}` });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('application/json');
  return (await res.json()) as Rpc;
}

async function chamar(name: string, args: unknown, chave = KEY_A): Promise<Resultado> {
  const r = await rpc('tools/call', { name, arguments: args }, chave);
  expect(r.error).toBeUndefined();
  return r.result as unknown as Resultado;
}

describe('MCP: protocolo', () => {
  it('initialize devolve a versao pedida (se suportada), tools e o nome do servidor', async () => {
    const r = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'teste', version: '0' },
    });
    expect(r.jsonrpc).toBe('2.0');
    expect(r.id).toBe(1);
    expect(r.result?.protocolVersion).toBe('2025-03-26');
    expect(r.result?.capabilities).toEqual({ tools: {} });
    expect((r.result?.serverInfo as { name: string }).name).toBe('playbook-api');
  });

  it('initialize com versao desconhecida responde a mais nova suportada', async () => {
    const r = await rpc('initialize', { protocolVersion: '1999-01-01' });
    expect(r.result?.protocolVersion).toBe('2025-06-18');
  });

  it('notificacao responde 202 sem corpo', async () => {
    const res = await postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  it('ping responde resultado vazio', async () => {
    const r = await rpc('ping');
    expect(r.result).toEqual({});
  });

  it('metodo desconhecido: -32601', async () => {
    const r = await rpc('resources/list');
    expect(r.error?.code).toBe(-32601);
  });

  it('JSON malformado: -32700; lote: -32600', async () => {
    const malformado = await postMcp('{"jsonrpc":');
    expect(malformado.status).toBe(400);
    expect(((await malformado.json()) as Rpc).error?.code).toBe(-32700);

    const lote = await postMcp([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    expect(lote.status).toBe(400);
    expect(((await lote.json()) as Rpc).error?.code).toBe(-32600);
  });

  it('GET e DELETE em /mcp: 405', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await app.request('/mcp', { method, headers: { Authorization: `Bearer ${KEY_A}` } }, env);
      expect(res.status).toBe(405);
    }
  });
});

describe('MCP: autenticacao', () => {
  it('sem chave: 401 com WWW-Authenticate e o erro de sempre', async () => {
    const res = await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, {});
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
    expect(await res.json()).toEqual({ error: 'missing_api_key' });
  });

  it('chave errada: 401 invalid_api_key', async () => {
    const res = await postMcp(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { Authorization: 'Bearer lk_live_chave_que_nao_existe' },
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
    expect(await res.json()).toEqual({ error: 'invalid_api_key' });
  });

  it('aceita a chave no X-API-KEY tambem', async () => {
    const res = await postMcp({ jsonrpc: '2.0', id: 7, method: 'ping' }, { 'X-API-KEY': KEY_A });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Rpc).id).toBe(7);
  });
});

describe('MCP: tools/list', () => {
  it('uma ferramenta por operacao do /v1, menos as que ficam de fora', async () => {
    const r = await rpc('tools/list');
    const tools = r.result?.tools as { name: string; description: string; inputSchema: Record<string, unknown> }[];
    const nomes = tools.map((t) => t.name);

    for (const esperada of [
      'send_message',
      'send_invitation',
      'list_chats',
      'start_chat',
      'get_chat',
      'send_message_to_chat',
      'get_profile',
      'search',
      'create_post',
      'list_accounts',
      'configure_webhook',
    ]) {
      expect(nomes).toContain(esperada);
    }
    // Rodar a propria chave trancaria o agente; anexo e binario.
    expect(nomes).not.toContain('rotate_key');
    expect(nomes).not.toContain('download_attachment');
    expect(new Set(nomes).size).toBe(nomes.length);

    // Spec servida: 45 operacoes no /v1, 2 de fora.
    const spec = (await (await app.request('/openapi.json', {}, env)).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const total = Object.entries(spec.paths)
      .filter(([p]) => p.startsWith('/v1/'))
      .reduce((n, [, ops]) => n + Object.keys(ops).length, 0);
    expect(nomes.length).toBe(total - 2);

    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(0);
      expect(t.inputSchema.type).toBe('object');
      // Nada de $ref nem palavra so do OpenAPI: o cliente MCP le JSON Schema.
      expect(JSON.stringify(t.inputSchema)).not.toMatch(/"\$ref"|"nullable"|"example"/);
    }
  });

  it('inputSchema junta path (obrigatorio), query e corpo, com account_id', async () => {
    const r = await rpc('tools/list');
    const tools = r.result?.tools as { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }[];
    const enviar = tools.find((t) => t.name === 'send_message_to_chat')!;
    expect(Object.keys(enviar.inputSchema.properties).sort()).toEqual(['account_id', 'chat_id', 'text']);
    expect(enviar.inputSchema.required).toEqual(['chat_id', 'text']);
    // Corpo multipart fica de fora: so o JSON (sem anexo).
    expect(enviar.inputSchema.properties).not.toHaveProperty('attachments');

    const listar = tools.find((t) => t.name === 'list_chats')!;
    expect(listar.inputSchema.properties).toHaveProperty('limit');
    expect(listar.inputSchema.properties).toHaveProperty('account_id');
    expect(listar.inputSchema.required).toBeUndefined();
  });
});

// A busca aceita account_id na query e no corpo (a pagina seguinte vai sem
// corpo). Na ferramenta ele e UM argumento, e vai sempre na query, que vale
// com e sem corpo.
describe('MCP: account_id que a rota aceita na query e no corpo', () => {
  it('vira um argumento so e vai na query, com o resto no corpo', async () => {
    const { montarCatalogo, montarChamada } = await import('../src/lib/mcpTools');
    const spec = await (await app.request('/openapi.json', {}, env)).json();
    const catalogo = montarCatalogo(spec);
    const busca = catalogo.ferramentas.find((f) => f.name === 'search')!;
    expect(Object.keys(busca.inputSchema.properties as object).filter((k) => k === 'account_id')).toHaveLength(1);

    const chamada = montarChamada(catalogo.operacoes.get('search')!, {
      account_id: 'acc_3f9c2b7a1d4e8f6051a2b3c4',
      cursor: 'abc',
      category: 'people',
    });
    expect(chamada.ok).toBe(true);
    if (!chamada.ok) return;
    expect(new URL(chamada.url, 'https://x').searchParams.get('account_id')).toBe('acc_3f9c2b7a1d4e8f6051a2b3c4');
    expect(JSON.parse(chamada.corpo!)).toEqual({ category: 'people' });
  });
});

describe('MCP: tools/call', () => {
  beforeEach(() => {
    vi.mocked(sendMessage).mockClear();
    vi.mocked(listChats).mockClear();
  });

  it('list_chats passa pela rota real, com a conta da chave', async () => {
    const r = await chamar('list_chats', { limit: 5 });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content[0]!.text)).toEqual({ ok: true, data: { items: [], cursor: null } });
    expect(listChats).toHaveBeenCalledTimes(1);
    const [, conta, opcoes] = vi.mocked(listChats).mock.calls[0]!;
    expect(conta).toBe(ACCT_A);
    expect(opcoes).toMatchObject({ limit: '5' });
  });

  it('send_message_to_chat: chat_id no caminho, texto no corpo, resposta projetada', async () => {
    const r = await chamar('send_message_to_chat', { chat_id: 'chat/1', text: 'oi' });
    expect(r.isError).toBe(false);
    expect(r.content[0]!.text).not.toContain('nao-sai');
    const [, chatId, texto, conta] = vi.mocked(sendMessage).mock.calls[0]!;
    expect(chatId).toBe('chat/1');
    expect(texto).toBe('oi');
    expect(conta).toBe(ACCT_A);
  });

  it('erro da rota volta com isError e o corpo de erro da API', async () => {
    const r = await chamar('list_chats', { limit: 0 });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toMatchObject({ error: 'invalid_limit' });
    expect(listChats).not.toHaveBeenCalled();
  });

  it('argumento obrigatorio faltando: isError sem chamar a rota', async () => {
    const r = await chamar('send_message_to_chat', { chat_id: 'c1' });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toEqual({ error: 'missing_argument', argument: 'text' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('argumento desconhecido ou caminho com ..: isError sem chamar a rota', async () => {
    const desconhecido = await chamar('send_message_to_chat', { chat_id: 'c1', text: 'oi', tenant_id: 'tB' });
    expect(JSON.parse(desconhecido.content[0]!.text)).toEqual({ error: 'unknown_argument', argument: 'tenant_id' });
    const ponto = await chamar('send_message_to_chat', { chat_id: '..', text: 'oi' });
    expect(JSON.parse(ponto.content[0]!.text)).toEqual({ error: 'invalid_argument', argument: 'chat_id' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('ferramenta desconhecida: erro JSON-RPC -32602', async () => {
    const r = await rpc('tools/call', { name: 'rotate_key', arguments: {} });
    expect(r.error?.code).toBe(-32602);
  });

  it('isolamento: chave A nao age pela conta de B, nem passando o account_id de B', async () => {
    for (const alheio of [ACCT_B, await accountIdPublico('tB')]) {
      const r = await chamar('send_message_to_chat', { chat_id: 'c1', text: 'oi', account_id: alheio });
      expect(r.isError).toBe(true);
      expect(JSON.parse(r.content[0]!.text)).toEqual({ error: 'account_not_found' });
    }
    expect(sendMessage).not.toHaveBeenCalled();

    // Cada chave age pela propria conta.
    await chamar('list_chats', {}, KEY_A);
    await chamar('list_chats', {}, KEY_B);
    expect(vi.mocked(listChats).mock.calls.map((c) => c[1])).toEqual([ACCT_A, ACCT_B]);
  });
});
