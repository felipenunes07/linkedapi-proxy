import { Hono } from 'hono';
import type { Context, ExecutionContext } from 'hono';
import type { Env, Variables } from '../types';
import { autenticarChave } from '../lib/tenants';
import { lerBytes, MAX_BYTES_JSON } from '../lib/entrada';
import { montarCatalogo, montarChamada } from '../lib/mcpTools';

// Servidor MCP remoto (auditoria B4): POST /mcp, Streamable HTTP sem estado,
// sempre respondendo application/json (sem SSE). Liga a API em agentes de IA
// (Claude, ChatGPT, Cursor) com a mesma chave lk_live_.
//
// Cada tools/call vira uma request interna para a propria API, com a chave do
// chamador no X-API-KEY. Assim o MCP nao tem caminho proprio ate a origem:
// conta resolvida no servidor, limite diario, isolamento e projecao sao os
// das rotas. Um `account_id` no argumento passa pela mesma conferencia de
// grupo do authMiddleware (F2.42), nunca por fora.

type Ctx = Context<{ Bindings: Env; Variables: Variables }>;
type Objeto = Record<string, unknown>;

export type Despachante = (req: Request, env: Env, ctx?: ExecutionContext) => Promise<Response> | Response;

const VERSOES = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const VERSAO_PADRAO = '2025-06-18';

const INSTRUCOES =
  'Playbook API: automacao do LinkedIn da sua conta. Comece por list_chats (conversas e chat_id) ' +
  'ou get_me. Enviar convite e mensagem consome o limite diario da conta. ' +
  'Com mais de uma conta, list_accounts mostra o account_id de cada uma.';

// A chave vem em Authorization: Bearer (o que os clientes MCP mandam) ou no
// X-API-KEY de sempre.
function chaveDoPedido(c: Ctx): string | undefined {
  const auth = c.req.header('Authorization');
  const bearer = auth?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return bearer || c.req.header('X-API-KEY') || undefined;
}

function rpcErro(c: Ctx, id: unknown, code: number, message: string, status: 200 | 400 = 200) {
  return c.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status);
}

function rpcResultado(c: Ctx, id: unknown, result: Objeto) {
  return c.json({ jsonrpc: '2.0', id, result });
}

function textoDaResposta(bruto: string): string {
  try {
    return JSON.stringify(JSON.parse(bruto), null, 2);
  } catch {
    return bruto;
  }
}

export function mcp(despachar: Despachante, spec: unknown) {
  const catalogo = montarCatalogo(spec);
  const rota = new Hono<{ Bindings: Env; Variables: Variables }>();

  rota.post('/', async (c) => {
    // Mesma checagem de chave das rotas (lib/tenants), antes de qualquer
    // metodo: chave errada nao chega nem a listar ferramentas.
    const apiKey = chaveDoPedido(c);
    if (!apiKey) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'missing_api_key' }, 401);
    }
    if (!(await autenticarChave(c.env, apiKey))) {
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return c.json({ error: 'invalid_api_key' }, 401);
    }

    const bytes = await lerBytes(c, MAX_BYTES_JSON);
    if (bytes === 'grande') return c.json({ error: 'body_too_large', max_bytes: MAX_BYTES_JSON }, 413);
    let msg: unknown;
    try {
      if (bytes === 'ilegivel') throw new Error('ilegivel');
      msg = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return rpcErro(c, null, -32700, 'Parse error', 400);
    }
    if (Array.isArray(msg)) return rpcErro(c, null, -32600, 'Batch nao suportado', 400);
    const m = msg && typeof msg === 'object' ? (msg as Objeto) : null;
    if (!m || m.jsonrpc !== '2.0') return rpcErro(c, m?.id, -32600, 'Invalid Request', 400);

    // Notificacao (sem id) ou resposta do cliente: nada a devolver.
    if (!('id' in m) || (typeof m.method !== 'string' && ('result' in m || 'error' in m))) {
      return c.body(null, 202);
    }
    const id = m.id;
    if (typeof m.method !== 'string') return rpcErro(c, id, -32600, 'Invalid Request', 400);
    const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Objeto;

    switch (m.method) {
      case 'initialize': {
        const pedida = params.protocolVersion;
        return rpcResultado(c, id, {
          protocolVersion: typeof pedida === 'string' && VERSOES.has(pedida) ? pedida : VERSAO_PADRAO,
          capabilities: { tools: {} },
          serverInfo: { name: 'playbook-api', version: '1.0.0' },
          instructions: INSTRUCOES,
        });
      }
      case 'ping':
        return rpcResultado(c, id, {});
      case 'tools/list':
        return rpcResultado(c, id, { tools: catalogo.ferramentas });
      case 'tools/call': {
        const nome = params.name;
        const op = typeof nome === 'string' ? catalogo.operacoes.get(nome) : undefined;
        if (!op) return rpcErro(c, id, -32602, `Ferramenta desconhecida: ${String(nome)}`);

        const chamada = montarChamada(op, params.arguments);
        if (!chamada.ok) {
          return rpcResultado(c, id, {
            content: [{ type: 'text', text: JSON.stringify(chamada.erro) }],
            isError: true,
          });
        }
        const headers: Record<string, string> = { 'X-API-KEY': apiKey };
        if (chamada.corpo !== undefined) headers['content-type'] = 'application/json';
        const req = new Request(new URL(chamada.url, c.req.url), {
          method: chamada.metodo,
          headers,
          body: chamada.corpo,
        });
        let ctx: ExecutionContext | undefined;
        try {
          ctx = c.executionCtx;
        } catch {
          ctx = undefined;
        }
        const res = await despachar(req, c.env, ctx);
        const texto = textoDaResposta(await res.text());
        return rpcResultado(c, id, {
          content: [{ type: 'text', text: texto }],
          isError: res.status >= 400,
        });
      }
      default:
        return rpcErro(c, id, -32601, `Metodo nao encontrado: ${m.method}`);
    }
  });

  // Sem estado e sem SSE: nao ha stream para abrir (GET) nem sessao para
  // encerrar (DELETE).
  rota.on(['GET', 'DELETE'], '/', (c) => {
    c.header('Allow', 'POST');
    return c.json({ error: 'method_not_allowed' }, 405);
  });

  return rota;
}
