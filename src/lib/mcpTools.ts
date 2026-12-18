// Ferramentas do servidor MCP (auditoria B4), geradas da spec servida em
// /openapi.json (ja com o `account_id` do F2.42). Uma ferramenta por operacao
// do /v1: rota nova ganha ferramenta sozinha, sem ninguem lembrar.
//
// A ferramenta so traduz argumentos em uma request HTTP para a propria API
// (routes/mcp.ts faz a chamada). Auth, conta, limite diario, isolamento e
// projecao continuam nas rotas, nao aqui.
//
// Fora do MCP, de proposito:
// - rotateKey (POST /v1/keys/rotate): revoga a chave usada na chamada. Um
//   agente que rodasse a propria chave se trancaria do lado de fora (a chave
//   configurada no cliente MCP morre na hora).
// - downloadAttachment (GET /v1/messages/{id}/attachments/{id}): devolve o
//   arquivo cru, e o resultado de ferramenta aqui e texto.
// O que so faz sentido no painel do navegador (conectar LinkedIn, gerar
// chave, assinatura) vive em /portal e nem esta na spec. Operacao so com
// corpo multipart (sem alternativa JSON) tambem ficaria de fora, porque
// arquivo nao cabe em argumento de ferramenta; hoje toda operacao multipart
// aceita JSON, e a ferramenta usa o corpo JSON (sem anexo).

type Objeto = Record<string, unknown>;

export const OPERACOES_FORA = new Set(['rotateKey', 'downloadAttachment']);

const METODOS = ['get', 'post', 'put', 'patch', 'delete'];

// Palavras so do OpenAPI 3.0, que JSON Schema nao conhece.
const SO_OPENAPI = new Set(['example', 'examples', 'nullable', 'discriminator', 'xml', 'externalDocs', 'readOnly', 'writeOnly']);

// Teto de profundidade ao seguir $ref (a spec nao tem ciclo hoje; isto so
// impede que um ciclo futuro trave o Worker).
const PROFUNDIDADE_MAX = 12;

export interface Ferramenta {
  name: string;
  description: string;
  inputSchema: Objeto;
}

export interface Operacao {
  metodo: string;
  caminho: string;
  path: string[];
  query: string[];
  corpo: string[];
  temCorpo: boolean;
  obrigatorios: string[];
}

export interface Catalogo {
  ferramentas: Ferramenta[];
  operacoes: Map<string, Operacao>;
}

function objeto(v: unknown): Objeto | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Objeto) : null;
}

function resolve(spec: Objeto, v: unknown): Objeto | null {
  let o = objeto(v);
  for (let i = 0; o && typeof o.$ref === 'string' && i < PROFUNDIDADE_MAX; i++) {
    const ref = o.$ref as string;
    if (!ref.startsWith('#/')) return null;
    let atual: unknown = spec;
    for (const parte of ref.slice(2).split('/')) atual = objeto(atual)?.[parte];
    o = objeto(atual);
  }
  return o;
}

// Schema do OpenAPI -> JSON Schema: $ref resolvido inline e palavras so do
// OpenAPI fora. `nullable` vira o tipo com "null".
function paraJsonSchema(spec: Objeto, v: unknown, profundidade = 0): unknown {
  if (Array.isArray(v)) return v.map((x) => paraJsonSchema(spec, x, profundidade));
  const o = resolve(spec, v);
  if (!o || profundidade > PROFUNDIDADE_MAX) return o ?? {};
  const saida: Objeto = {};
  for (const [k, valor] of Object.entries(o)) {
    if (SO_OPENAPI.has(k)) continue;
    if (k === 'properties') {
      const props: Objeto = {};
      for (const [nome, sub] of Object.entries(objeto(valor) ?? {})) {
        props[nome] = paraJsonSchema(spec, sub, profundidade + 1);
      }
      saida.properties = props;
    } else if (k === 'items' || k === 'additionalProperties' || k === 'not') {
      saida[k] = typeof valor === 'boolean' ? valor : paraJsonSchema(spec, valor, profundidade + 1);
    } else if (k === 'allOf' || k === 'anyOf' || k === 'oneOf') {
      saida[k] = paraJsonSchema(spec, valor, profundidade + 1);
    } else {
      saida[k] = valor;
    }
  }
  if (o.nullable === true && typeof saida.type === 'string') saida.type = [saida.type, 'null'];
  return saida;
}

// Propriedades e obrigatorios do corpo, inclusive de um allOf (o que o
// openapiContas monta quando o schema nao tem `properties`).
function camposDoCorpo(spec: Objeto, schema: unknown): { props: Objeto; required: string[] } {
  const s = resolve(spec, schema);
  const props: Objeto = {};
  const required: string[] = [];
  if (!s) return { props, required };
  for (const [nome, sub] of Object.entries(objeto(s.properties) ?? {})) {
    props[nome] = paraJsonSchema(spec, sub, 1);
  }
  if (Array.isArray(s.required)) required.push(...s.required.filter((r): r is string => typeof r === 'string'));
  for (const parte of Array.isArray(s.allOf) ? s.allOf : []) {
    const sub = camposDoCorpo(spec, parte);
    Object.assign(props, sub.props);
    required.push(...sub.required);
  }
  return { props, required };
}

function snakeCase(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function descricao(op: Objeto, metodo: string, caminho: string): string {
  const resumo = typeof op.summary === 'string' ? op.summary.trim() : '';
  const texto = typeof op.description === 'string' ? op.description.trim() : '';
  const cabeca = `${resumo || caminho} (${metodo.toUpperCase()} ${caminho})`;
  return texto ? `${cabeca}\n\n${texto}` : cabeca;
}

export function montarCatalogo(specOriginal: unknown): Catalogo {
  const spec = objeto(specOriginal) ?? {};
  const ferramentas: Ferramenta[] = [];
  const operacoes = new Map<string, Operacao>();

  for (const [caminho, item] of Object.entries(objeto(spec.paths) ?? {})) {
    if (!caminho.startsWith('/v1/')) continue;
    for (const metodo of METODOS) {
      const op = objeto(objeto(item)?.[metodo]);
      if (!op) continue;
      const operationId = typeof op.operationId === 'string' ? op.operationId : '';
      if (OPERACOES_FORA.has(operationId)) continue;

      const corpoDaOp = resolve(spec, op.requestBody);
      const conteudo = objeto(corpoDaOp?.content) ?? {};
      const json = objeto(conteudo['application/json']);
      // So multipart: arquivo nao cabe em argumento de ferramenta.
      if (!json && Object.keys(conteudo).length > 0) continue;

      const properties: Objeto = {};
      const obrigatorios: string[] = [];
      const path: string[] = [];
      const query: string[] = [];
      const corpo: string[] = [];
      const acrescenta = (nome: string, schema: unknown, lista: string[]) => {
        // Nome repetido entre path, query e corpo deixaria a ferramenta
        // ambigua: falha alto na carga, e o teste pega.
        if (nome in properties) throw new Error(`mcp_argumento_duplicado: ${operationId} ${nome}`);
        properties[nome] = schema;
        lista.push(nome);
      };

      for (const p of Array.isArray(op.parameters) ? op.parameters : []) {
        const param = resolve(spec, p);
        if (!param || typeof param.name !== 'string') continue;
        if (param.in !== 'path' && param.in !== 'query') continue;
        const schema = objeto(paraJsonSchema(spec, param.schema ?? {})) ?? {};
        if (typeof param.description === 'string' && schema.description === undefined) {
          schema.description = param.description;
        }
        if (param.in === 'path') {
          acrescenta(param.name, schema, path);
          obrigatorios.push(param.name);
        } else {
          acrescenta(param.name, schema, query);
          if (param.required === true) obrigatorios.push(param.name);
        }
      }

      if (json) {
        const { props, required } = camposDoCorpo(spec, json.schema);
        for (const [nome, schema] of Object.entries(props)) {
          // account_id e o unico campo que a API aceita na query E no corpo
          // (lib/contas.ts, lerContaPedida). Quando a rota documenta os dois
          // (corpo opcional, como a busca), a ferramenta tem um argumento so
          // e ele vai na query, que vale com e sem corpo.
          if (nome === 'account_id' && query.includes(nome)) continue;
          acrescenta(nome, schema, corpo);
        }
        for (const r of required) if (corpo.includes(r) && !obrigatorios.includes(r)) obrigatorios.push(r);
      }

      const name = operationId ? snakeCase(operationId) : snakeCase(`${metodo}_${caminho}`);
      const inputSchema: Objeto = { type: 'object', properties, additionalProperties: false };
      if (obrigatorios.length > 0) inputSchema.required = obrigatorios;
      ferramentas.push({ name, description: descricao(op, metodo, caminho), inputSchema });
      operacoes.set(name, {
        metodo: metodo.toUpperCase(),
        caminho,
        path,
        query,
        corpo,
        temCorpo: Boolean(json),
        obrigatorios,
      });
    }
  }
  return { ferramentas, operacoes };
}

export type Chamada =
  | { ok: true; metodo: string; url: string; corpo?: string }
  | { ok: false; erro: Objeto };

function primitivo(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

// Argumentos da ferramenta -> request para a rota. Erro aqui volta para o
// agente como resultado com isError, sem tocar a rota.
export function montarChamada(op: Operacao, argumentos: unknown): Chamada {
  const args = argumentos === undefined || argumentos === null ? {} : objeto(argumentos);
  if (!args) return { ok: false, erro: { error: 'invalid_arguments' } };

  const conhecidos = new Set([...op.path, ...op.query, ...op.corpo]);
  for (const nome of Object.keys(args)) {
    if (!conhecidos.has(nome)) return { ok: false, erro: { error: 'unknown_argument', argument: nome } };
  }
  for (const nome of op.obrigatorios) {
    if (args[nome] === undefined || args[nome] === null || args[nome] === '') {
      return { ok: false, erro: { error: 'missing_argument', argument: nome } };
    }
  }

  let caminho = op.caminho;
  for (const nome of op.path) {
    const v = args[nome];
    // `.` e `..` virariam outra rota quando a URL e normalizada.
    if (!primitivo(v) || String(v) === '.' || String(v) === '..') {
      return { ok: false, erro: { error: 'invalid_argument', argument: nome } };
    }
    caminho = caminho.replace(`{${nome}}`, encodeURIComponent(String(v)));
  }

  const qs = new URLSearchParams();
  for (const nome of op.query) {
    const v = args[nome];
    if (v === undefined || v === null) continue;
    if (!primitivo(v)) return { ok: false, erro: { error: 'invalid_argument', argument: nome } };
    qs.set(nome, String(v));
  }
  const busca = qs.toString();
  const url = busca ? `${caminho}?${busca}` : caminho;

  if (!op.temCorpo) return { ok: true, metodo: op.metodo, url };
  const corpo: Objeto = {};
  for (const nome of op.corpo) {
    if (args[nome] !== undefined) corpo[nome] = args[nome];
  }
  return { ok: true, metodo: op.metodo, url, corpo: JSON.stringify(corpo) };
}
