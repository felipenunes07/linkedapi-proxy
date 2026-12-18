import { describe, it, expect } from 'vitest';
import app from '../src/index';
import type { Env } from '../src/types';
import { memoryKV } from './helpers';

// Marco 5: a doc publica (openapi.json + /docs) e a superficie que o testador
// abre. Dois criterios: (1) as rotas respondem sem auth; (2) nada de
// segredo/infra vaza. A doc "e a nossa API", nao pode citar Unipile/DSN/etc.

const env = {
  ENVIRONMENT: 'test',
  UNIPILE_DSN: 'apiX.unipile.com:0000',
  UNIPILE_MASTER_TOKEN: 'master-token-nunca-vaza',
  SUPABASE_URL: 'https://fake.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-nunca-vaza',
  RATE_LIMIT: memoryKV(),
} as Env;

// Termos que NAO podem aparecer na superficie publica (case-insensitive).
// `account_id` saiu da lista em F2.42: agora e o NOSSO id de conta (acc_...),
// documentado de proposito. O id da origem continua sem aparecer (o teste de
// formato abaixo garante que o exemplo e o nosso).
// Nome antigo do produto e servidor de desenvolvimento tambem nao (revisao da
// doc de 2026-12-17: os dois passaram por este teste e chegaram ao cliente).
const FORBIDDEN = [
  'unipile',
  'dsn',
  'master',
  'service_role',
  'linkedapi',
  'playbook api',
  'localhost',
  '127.0.0.1',
];

// Palavras que, sem acento, sao erro de portugues na doc publica. Lista de
// guarda (nao exaustiva): pega a volta do texto sem acento.
const SEM_ACENTO = [
  'nao', 'voce', 'sao', 'ate', 'entao', 'tambem', 'codigo', 'codigos', 'pagina',
  'secao', 'conexao', 'invalido', 'diario', 'diarios', 'requisicao', 'unica',
  'propria', 'maximo', 'minimo', 'alem', 'sessao', 'Autenticacao', 'Paginacao',
  'Documentacao', 'Producao', 'Duvida', 'Prospeccao', 'Conteudo',
];


describe('GET /openapi.json', () => {
  it('responde 200 sem auth e entrega a spec', async () => {
    const res = await app.request('/openapi.json', {}, env);
    expect(res.status).toBe(200);
    const spec = (await res.json()) as { openapi: string; paths: unknown };
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths).toBeTruthy();
  });

  it('nao vaza termos de infra/segredo', async () => {
    const res = await app.request('/openapi.json', {}, env);
    const text = (await res.text()).toLowerCase();
    for (const term of FORBIDDEN) {
      expect(text).not.toContain(term);
    }
  });

  it('descreve os 3 endpoints da V1 e o security scheme X-API-KEY', async () => {
    const res = await app.request('/openapi.json', {}, env);
    const spec = (await res.json()) as {
      paths: Record<string, unknown>;
      components: { securitySchemes: Record<string, { name?: string }> };
    };
    expect(spec.paths['/v1/messages']).toBeTruthy();
    expect(spec.paths['/v1/invitations']).toBeTruthy();
    expect(spec.paths['/v1/chats']).toBeTruthy();
    expect(spec.components.securitySchemes.apiKey?.name).toBe('X-API-KEY');
  });
});

describe('doc publica: nome, servidor e texto', () => {
  it('o produto se chama PlugIn na spec e na pagina /docs', async () => {
    const spec = (await (await app.request('/openapi.json', {}, env)).json()) as {
      info: { title: string; contact?: { email?: string } };
    };
    expect(spec.info.title).toBe('PlugIn');
    expect(spec.info.contact?.email).toBe('contato@playbooklab.com.br');
    const html = await (await app.request('/docs', {}, env)).text();
    expect(html).toContain('<title>PlugIn');
    expect(html).not.toMatch(/linkedin api/i);
  });

  // openapiContas troca a frase "a conta e determinada pela chave" pela
  // secao de varias contas. Se o texto da spec mudar e a troca falhar, a doc
  // volta a dizer que o cliente nao pode escolher a conta, sem erro nenhum.
  it('a introducao fala de varias contas, nao de conta fixa pela chave', async () => {
    const spec = (await (await app.request('/openapi.json', {}, env)).json()) as {
      info: { description: string };
    };
    expect(spec.info.description).toContain('## Várias contas com uma chave');
    expect(spec.info.description).not.toMatch(/determinada pela chave/);
    expect(spec.info.description).toContain('| `account_not_found` |');
  });

  it('so o servidor de producao aparece para o cliente', async () => {
    const spec = (await (await app.request('/openapi.json', {}, env)).json()) as {
      servers: Array<{ url: string }>;
    };
    expect(spec.servers.map((s) => s.url)).toEqual(['https://api.playbooklab.com.br']);
  });

  it('texto da spec e da pagina /docs com acento', async () => {
    const spec = await (await app.request('/openapi.json', {}, env)).text();
    const html = await (await app.request('/docs', {}, env)).text();
    for (const [nome, texto] of [['spec', spec], ['/docs', html]] as const) {
      const achadas = SEM_ACENTO.filter((p) => new RegExp(`(?<![\\p{L}_])${p}(?![\\p{L}_])`, 'iu').test(texto));
      expect({ nome, achadas }).toEqual({ nome, achadas: [] });
    }
  });

  // Busca: a pagina seguinte vai sem corpo (so ?cursor=). Quem tem varias
  // contas precisa mandar o account_id na query, senao o cursor (lacrado por
  // conta) responde 400 invalid_cursor.
  it('rota com corpo opcional documenta account_id tambem na query', async () => {
    const spec = (await (await app.request('/openapi.json', {}, env)).json()) as {
      paths: Record<string, Record<string, { parameters?: Array<{ $ref?: string; name?: string }> }>>;
    };
    const params = spec.paths['/v1/search']!.post!.parameters ?? [];
    expect(params.some((p) => p.$ref === '#/components/parameters/AccountId')).toBe(true);
  });
});

describe('openapi.json x rotas do Worker', () => {
  // A doc e a unica superficie que o integrador le: rota sem doc nao existe
  // para ele, e doc sem rota e promessa quebrada. Compara metodo + caminho.
  it('toda rota /v1 esta documentada, e todo caminho documentado existe', async () => {
    const spec = (await (await app.request('/openapi.json', {}, env)).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const documentadas = new Set<string>();
    for (const [caminho, ops] of Object.entries(spec.paths)) {
      for (const metodo of Object.keys(ops)) {
        documentadas.add(`${metodo.toUpperCase()} ${caminho}`);
      }
    }
    const registradas = new Set(
      app.routes
        .filter((r) => r.path.startsWith('/v1/') && r.method !== 'ALL')
        .map((r) => `${r.method} ${r.path.replace(/:([a-z_]+)/g, '{$1}')}`),
    );
    // Garante que a comparacao nao e vazia (app.routes mudou de forma?).
    expect(registradas.size).toBeGreaterThan(40);
    expect([...registradas].filter((r) => !documentadas.has(r))).toEqual([]);
    expect([...documentadas].filter((d) => !registradas.has(d))).toEqual([]);
  });
});

describe('GET /docs', () => {
  it('responde 200 sem auth com HTML do Scalar apontando para /openapi.json', async () => {
    const res = await app.request('/docs', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('data-url="/openapi.json"');
  });

  it('nao serve os comentarios internos do CSS e do script', async () => {
    const html = await (await app.request('/docs', {}, env)).text();
    expect(html).not.toMatch(/\/\*/);
    expect(html).not.toMatch(/^[ \t]*\/\//m);
    expect(html).toContain('function aplicarTema');
    expect(html).toContain('--scalar-background-3');
  });

  it('nao vaza termos de infra/segredo', async () => {
    const res = await app.request('/docs', {}, env);
    const html = (await res.text()).toLowerCase();
    for (const term of FORBIDDEN) {
      expect(html).not.toContain(term);
    }
  });
});

describe('exemplos da doc', () => {
  // O integrador copia o exemplo antes de ler o schema. Resposta de sucesso
  // sem exemplo deixa ele adivinhando; exemplo com campo que a API nao manda
  // e promessa quebrada. Confere as duas coisas em toda operacao.
  type No = Record<string, unknown>;
  async function carregar() {
    return (await (await app.request('/openapi.json', {}, env)).json()) as {
      paths: Record<string, Record<string, No>>;
      components: { schemas: Record<string, No> };
    };
  }

  it('toda resposta de sucesso em JSON tem exemplo', async () => {
    const spec = await carregar();
    const sem: string[] = [];
    for (const [caminho, ops] of Object.entries(spec.paths)) {
      for (const [metodo, op] of Object.entries(ops)) {
        const respostas = (op.responses ?? {}) as Record<string, No>;
        for (const [codigo, r] of Object.entries(respostas)) {
          const json = (r.content as No | undefined)?.['application/json'] as No | undefined;
          if (codigo.startsWith('2') && json && json.example === undefined && json.examples === undefined) {
            sem.push(`${metodo.toUpperCase()} ${caminho}`);
          }
        }
      }
    }
    expect(sem).toEqual([]);
  });

  it('todo campo de exemplo existe no schema da resposta', async () => {
    const spec = await carregar();
    const resolver = (s: No): No =>
      typeof s.$ref === 'string' ? resolver(spec.components.schemas[s.$ref.split('/').pop()!]!) : s;
    const erros: string[] = [];
    const conferir = (ex: unknown, schema: No, onde: string) => {
      const s = resolver(schema);
      if (Array.isArray(ex) && s.items) {
        ex.forEach((x, i) => conferir(x, s.items as No, `${onde}[${i}]`));
      } else if (ex && typeof ex === 'object' && !Array.isArray(ex) && s.properties) {
        const props = s.properties as Record<string, No>;
        for (const [k, v] of Object.entries(ex)) {
          if (!(k in props)) erros.push(`${onde}.${k}`);
          else conferir(v, props[k]!, `${onde}.${k}`);
        }
      }
    };
    for (const [caminho, ops] of Object.entries(spec.paths)) {
      for (const [metodo, op] of Object.entries(ops)) {
        for (const [codigo, r] of Object.entries((op.responses ?? {}) as Record<string, No>)) {
          const json = (r.content as No | undefined)?.['application/json'] as No | undefined;
          if (codigo.startsWith('2') && json?.example !== undefined && json.schema) {
            conferir(json.example, json.schema as No, `${metodo.toUpperCase()} ${caminho}`);
          }
        }
      }
    }
    expect(erros).toEqual([]);
  });
});

// Fontes da cadeia do /v1 (auth, conta escolhida, limites, entrada, erros da
// origem e as rotas). Codigo de erro que uma delas devolve e a doc nao cita
// deixa o integrador sem saber o que fazer com ele.
import fonteIndex from '../src/index.ts?raw';
import fonteAuth from '../src/middleware/auth.ts?raw';
import fonteRateLimit from '../src/middleware/rateLimit.ts?raw';
import fonteContas from '../src/lib/contas.ts?raw';
import fonteTenants from '../src/lib/tenants.ts?raw';
import fonteEntrada from '../src/lib/entrada.ts?raw';
import fonteErros from '../src/lib/erros.ts?raw';
import fonteLinkedin from '../src/routes/linkedin.ts?raw';
import fonteSelfservice from '../src/routes/selfservice.ts?raw';
import fonteRotaContas from '../src/routes/contas.ts?raw';
import {
  CAMPOS_BUSCA_EMPRESA,
  CAMPOS_BUSCA_PESSOA,
  CAMPOS_COMENTARIO,
  CAMPOS_EMPRESA,
  CAMPOS_PERFIL,
  CAMPOS_POST,
} from '../src/lib/projecoes';
import { WEBHOOK_EVENTS } from '../src/lib/clientWebhooks';

describe('doc completa', () => {
  type No = Record<string, unknown>;
  async function carregar() {
    return (await (await app.request('/openapi.json', {}, env)).json()) as {
      info: { description: string };
      paths: Record<string, Record<string, No>>;
      components: { schemas: Record<string, No> };
      webhooks?: Record<string, Record<string, No>>;
    };
  }

  // Codigos fora do /v1 que moram nos mesmos arquivos (CORS da landing).
  const FORA_DO_V1 = new Set(['forbidden_origin']);

  function codigosDoCodigo(): Set<string> {
    const fontes = [
      fonteIndex, fonteAuth, fonteRateLimit, fonteContas, fonteTenants,
      fonteEntrada, fonteErros, fonteLinkedin, fonteSelfservice, fonteRotaContas,
    ];
    const codigos = new Set<string>();
    for (const fonte of fontes) {
      // `error: 'a'` e as unioes de tipo `error: 'a' | 'b'`.
      for (const m of fonte.matchAll(/error: *('[a-z_]+'(?: *\| *'[a-z_]+')*)/g)) {
        for (const c of m[1]!.matchAll(/'([a-z_]+)'/g)) codigos.add(c[1]!);
      }
    }
    // `invalid_${nome}` do id no caminho: um codigo por parametro de rota.
    for (const r of app.routes) {
      if (!r.path.startsWith('/v1/')) continue;
      for (const p of r.path.matchAll(/:([a-z_]+)/g)) codigos.add(`invalid_${p[1]}`);
    }
    for (const c of FORA_DO_V1) codigos.delete(c);
    return codigos;
  }

  it('todo codigo de erro que o /v1 devolve esta na tabela de erros da introducao', async () => {
    const spec = await carregar();
    const codigos = codigosDoCodigo();
    expect(codigos.size).toBeGreaterThan(50);
    const faltando = [...codigos].filter((c) => !spec.info.description.includes(`| \`${c}\` |`));
    expect(faltando).toEqual([]);
  });

  it('todo campo que a projecao devolve esta no schema da resposta', async () => {
    const spec = await carregar();
    const pares: Array<[string, readonly string[]]> = [
      ['Profile', CAMPOS_PERFIL],
      ['Company', CAMPOS_EMPRESA],
      ['Post', CAMPOS_POST],
      ['Comment', CAMPOS_COMENTARIO],
      ['SearchResult', [...CAMPOS_BUSCA_PESSOA, ...CAMPOS_BUSCA_EMPRESA]],
    ];
    const faltando: string[] = [];
    for (const [schema, campos] of pares) {
      const props = (spec.components.schemas[schema]?.properties ?? {}) as No;
      for (const campo of campos) if (!(campo in props)) faltando.push(`${schema}.${campo}`);
    }
    expect(faltando).toEqual([]);
  });

  it('todo evento de webhook tem payload documentado, com exemplo que bate com o schema', async () => {
    const spec = await carregar();
    const webhooks = spec.webhooks ?? {};
    const problemas: string[] = [];
    for (const evento of WEBHOOK_EVENTS) {
      const op = webhooks[evento]?.post;
      const json = ((op?.requestBody as No | undefined)?.content as No | undefined)?.[
        'application/json'
      ] as No | undefined;
      if (!json?.schema || json.example === undefined) {
        problemas.push(`${evento}: sem schema ou exemplo`);
        continue;
      }
      const ex = json.example as { type?: string; data?: No };
      if (ex.type !== evento) problemas.push(`${evento}: exemplo com type ${ex.type}`);
      const ref = (json.schema as No).$ref as string | undefined;
      const schema = ref ? spec.components.schemas[ref.split('/').pop()!] : undefined;
      const data = ((schema?.properties as No | undefined)?.data as No | undefined);
      const dataRef = data?.$ref as string | undefined;
      const props = ((dataRef ? spec.components.schemas[dataRef.split('/').pop()!] : data)?.properties ??
        {}) as No;
      if (!('account_id' in props)) problemas.push(`${evento}: data sem account_id`);
      for (const k of Object.keys(ex.data ?? {})) {
        if (!(k in props)) problemas.push(`${evento}: data.${k} fora do schema`);
      }
    }
    expect(problemas).toEqual([]);
  });

  it('nenhum texto da doc usa travessao', async () => {
    const texto = await (await app.request('/openapi.json', {}, env)).text();
    expect(texto).not.toMatch(/[–—]/);
  });
});
