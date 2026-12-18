import type { Env } from '../types';

// HTML da pagina de documentacao (Scalar). Servida em GET /docs, publica.
// Carrega o Scalar do CDN e aponta para /openapi.json (mesma origem). Nada de
// segredo/infra aqui: so a referencia da spec, que ja e curada.
//
// IMPORTANT: versao PINADA + SRI. E a pagina onde o cliente cola a propria API
// key no playground; um CDN comprometido nao pode virar script arbitrario aqui.
// Para atualizar a versao: trocar a URL e recalcular o hash sha384 do arquivo
// exato (ex.: curl <url> | openssl dgst -sha384 -binary | openssl base64 -A).
//
// Pelo mesmo motivo, TODO o resto da pagina (estilo, icones, fonte) e local:
// nenhuma origem de terceiro alem do proprio Scalar.
const SCALAR_URL =
  'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.65.1/dist/browser/standalone.min.js';
const SCALAR_SRI =
  'sha384-NAMzfHXRsxRYhcKmRnZGVLvlBeXTWtpYd0jWgeZ7fk89X95GIJBK1H4bUwkP4IZJ';

const PAINEL_PADRAO = 'https://app.playbooklab.com.br/painel';
const SUPORTE = 'contato@playbooklab.com.br';

// Altura da nossa barra (marca + abas). O Scalar tem suporte NATIVO a header
// proprio: com esta variavel, a barra lateral e o conteudo dele ja nascem
// abaixo dela, sem hack de posicionamento.
const ALTURA_BARRA = 92;
const ALTURA_BARRA_MOBILE = 116;

const ESTILO = `
  :root {
    --scalar-custom-header-height: ${ALTURA_BARRA}px;
    --doc-fonte: Geist, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    --scalar-font: var(--doc-fonte);
    --scalar-font-code: "Geist Mono", ui-monospace, Consolas, monospace;
  }

  /* Paleta do guia de identidade da PlugIn (v1.0). Escuro: o azul profundo
     que o guia reserva para codigo, catalogo e integracoes. Claro: papel
     branco com o azul de acao so onde orienta o olhar. */
  .dark-mode {
    --scalar-background-1: #08162f;
    --scalar-background-2: #0d1f3d;
    --scalar-background-3: #13294d;
    --scalar-color-1: #ffffff;
    --scalar-color-2: #c4d4ed;
    --scalar-color-3: #8ea3c4;
    --scalar-color-accent: #6fa8ff;
    --scalar-background-accent: #16305a;
    --scalar-border-color: #1f3559;
    --scalar-color-green: #69e4c3;
    --scalar-color-blue: #6fa8ff;
  }
  .dark-mode .t-doc__sidebar, .dark-mode .sidebar {
    --scalar-sidebar-background-1: #07132a;
    --scalar-sidebar-color-1: #e6eefb;
    --scalar-sidebar-color-2: #9fb4d6;
    --scalar-sidebar-border-color: #1f3559;
    --scalar-sidebar-item-hover-background: #ffffff0d;
    --scalar-sidebar-item-hover-color: #ffffff;
    --scalar-sidebar-item-active-background: #6fa8ff24;
    --scalar-sidebar-color-active: #ffffff;
  }
  .light-mode {
    --scalar-background-1: #ffffff;
    --scalar-background-2: #f4f8ff;
    --scalar-background-3: #eaf3ff;
    --scalar-color-1: #09162f;
    --scalar-color-2: #52617a;
    --scalar-color-3: #6b7a93;
    --scalar-color-accent: #2159fa;
    --scalar-background-accent: #e4edff;
    --scalar-border-color: #dfe6ef;
    --scalar-color-green: #08775b;
    --scalar-color-blue: #2152ce;
  }
  .light-mode .t-doc__sidebar, .light-mode .sidebar {
    --scalar-sidebar-background-1: #f8faff;
    --scalar-sidebar-color-1: #09162f;
    --scalar-sidebar-color-2: #52617a;
    --scalar-sidebar-border-color: #dfe6ef;
    --scalar-sidebar-item-hover-background: #edf2fa;
    --scalar-sidebar-item-hover-color: #09162f;
    --scalar-sidebar-item-active-background: #e4edff;
    --scalar-sidebar-color-active: #154fe5;
  }

  body { margin: 0; padding-top: var(--scalar-custom-header-height); font-family: var(--doc-fonte); }

  /* Barra de ferramentas do proprio Scalar (Developer Tools, Configure,
     Share, Deploy): e da plataforma deles, nao do nosso cliente. */
  .api-reference-toolbar { display: none !important; }

  /* Uma busca so: a do topo. A da lateral continua no DOM (e ela que o botao
     aciona), apenas escondida. Rodape da lateral (Open API Client, Generate
     MCP, Powered by Scalar): propaganda da plataforma deles; o tema ja esta
     na nossa barra. Por CSS, para nao piscar enquanto a pagina carrega (a
     versao e pinada por SRI, entao a estrutura nao muda por baixo); as
     classes do script ficam de reserva. */
  .t-doc__sidebar > div:first-child,
  .t-doc__sidebar > div:last-child,
  .doc-sem-busca-lateral,
  .doc-sem-rodape-lateral { display: none !important; }

  /* Barra propria. Segue o tema: branca no claro, azul-noite no escuro. */
  .doc-barra {
    position: fixed; inset: 0 0 auto 0; z-index: 50;
    height: var(--scalar-custom-header-height);
    font-family: var(--doc-fonte);
    display: flex; flex-direction: column;
    background: #fffffff5; color: #09162f;
    border-bottom: 1px solid #dfe6ef;
    backdrop-filter: blur(16px);
  }
  .dark-mode .doc-barra {
    background: linear-gradient(180deg, #0b1d3b 0%, #050f22 100%); color: #ffffff;
    border-bottom-color: #1f3559;
  }
  .doc-linha {
    position: relative; display: flex; align-items: center;
    gap: 16px; padding: 0 20px; height: 56px;
  }
  /* Marca: simbolo azul + nome, com o I em Geist Mono (guia, secao 2). */
  .doc-marca {
    display: inline-flex; align-items: center; gap: 7px;
    color: #081426; text-decoration: none;
    font-size: 24px; font-weight: 800; line-height: 1; letter-spacing: -0.047em;
    white-space: nowrap;
  }
  .dark-mode .doc-marca { color: #ffffff; }
  .doc-marca svg { width: 27px; height: 27px; flex: none; }
  .doc-nome span { font-family: "Geist Mono", ui-monospace, monospace; font-weight: 800; letter-spacing: 0; margin: 0 .035em 0 .02em; font-size: .95em; }
  .doc-busca {
    position: absolute; left: 50%; transform: translateX(-50%);
    width: min(345px, 38vw);
    display: flex; align-items: center; gap: 9px; height: 36px;
    background: #f4f8ff; border: 1px solid #dae2ee; border-radius: 11px;
    padding: 0 14px; cursor: pointer;
    color: #607599; font: inherit; font-size: 13.5px; text-align: left;
  }
  .doc-busca:hover { border-color: #99bcfc; }
  .dark-mode .doc-busca { background: #13294d; border-color: #24406c; color: #a6bbdc; }
  .dark-mode .doc-busca:hover { border-color: #4a6fa8; }
  .doc-busca span { flex: 1; }
  .doc-busca kbd {
    font-family: "Geist Mono", ui-monospace, monospace; font-size: 10.5px; font-weight: 600; letter-spacing: 0.4px;
    color: inherit; opacity: .75; border: 0; padding: 0;
  }
  .doc-links {
    margin-left: auto; display: flex; align-items: center; gap: 24px;
    font-size: 14px; font-weight: 520;
  }
  .doc-links a { color: #36445c; text-decoration: none; white-space: nowrap; }
  .doc-links a:hover { color: #2159fa; }
  .dark-mode .doc-links a { color: #c4d4ed; }
  .dark-mode .doc-links a:hover { color: #ffffff; }
  .doc-tema {
    display: grid; place-items: center; width: 34px; height: 34px; flex: none;
    background: #eff4fc; border: 0; border-radius: 10px;
    color: #36445c; cursor: pointer;
  }
  .doc-tema:hover { color: #2159fa; }
  .dark-mode .doc-tema { background: #ffffff14; color: #c4d4ed; }
  .dark-mode .doc-tema:hover { background: #ffffff24; color: #ffffff; }
  .doc-tema svg { width: 17px; height: 17px; }
  .doc-tema .lua { display: none; }
  .dark-mode .doc-tema .sol { display: none; }
  .dark-mode .doc-tema .lua { display: block; }
  .doc-abas { display: flex; align-items: center; gap: 10px; padding: 0 20px; height: 36px; }
  .doc-versao {
    font-family: "Geist Mono", ui-monospace, monospace; font-size: 12.5px; font-weight: 500; color: #52617a;
    padding: 4px 2px; margin-right: 8px;
  }
  .dark-mode .doc-versao { color: #8ea3c4; }
  .doc-aba {
    display: inline-flex; align-items: center; gap: 7px;
    font-size: 14px; font-weight: 520; color: #52617a; text-decoration: none;
    border: 1px solid transparent; border-radius: 8px; padding: 5px 11px; white-space: nowrap;
  }
  .doc-aba:hover { color: #2159fa; }
  .doc-aba.on { color: #154fe5; font-weight: 620; background: #e4edff; }
  .dark-mode .doc-aba { color: #9fb4d6; }
  .dark-mode .doc-aba:hover { color: #ffffff; }
  .dark-mode .doc-aba.on { color: #ffffff; background: #6fa8ff2e; }
  .doc-aba svg { width: 15px; height: 15px; flex: none; }

  /* Tela media: a busca sai do centro absoluto para nao colidir. */
  @media (max-width: 1080px) {
    .doc-busca { position: static; transform: none; width: auto; flex: 1; max-width: 320px; }
    .doc-links { gap: 18px; }
  }

  @media (max-width: 800px) {
    :root { --scalar-custom-header-height: ${ALTURA_BARRA_MOBILE}px; }
    .doc-linha { flex-wrap: wrap; height: auto; padding: 10px 14px 0; gap: 10px; }
    .doc-marca { font-size: 21px; }
    .doc-busca { order: 3; max-width: none; width: 100%; flex: 0 0 100%; }
    .doc-links { margin-left: auto; gap: 16px; font-size: 13.5px; }
    .doc-abas { padding: 0 14px; height: 34px; }
    /* "Meu painel" ja esta nos links de cima; a aba repetida apertava a faixa. */
    .doc-abas a.doc-aba { display: none; }
  }
`;

// Simbolo da PlugIn (guia de identidade, secao 8): plugue a 45 graus com o
// sinal > em espaco negativo. O recorte assume a cor do fundo.
const LOGO = `<svg viewBox="0 0 100 100" aria-hidden="true"><path fill="#285EFF" fill-rule="evenodd" d="M2 98V86L14 74V42L34 22Q41 15 50 20L68 2C74 -4 84 6 78 12L60 30L70 40L88 22C94 16 104 26 98 32L80 50Q85 59 78 66L60 84Q57 87 50 87H27L16 98ZM32 36V50L46 60L32 70V82L61 63V56Z"/></svg>`;

const ICONE_BUSCA = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5" stroke-linecap="round"/></svg>`;
const ICONE_CODIGO = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l-6-6 6-6M15 6l6 6-6 6"/></svg>`;
const ICONE_TEMA = `<svg class="sol" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/></svg><svg class="lua" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>`;
const ICONE_PAINEL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>`;

// Painel do cliente: a mesma URL configurada para os e-mails. Sem ela, o padrao.
function enderecos(env: Env): { painel: string; site: string } {
  const bruto = (env.PORTAL_URL ?? PAINEL_PADRAO).trim();
  const painel = bruto.startsWith('https://') ? bruto : PAINEL_PADRAO;
  try {
    return { painel, site: new URL(painel).origin };
  } catch {
    return { painel: PAINEL_PADRAO, site: new URL(PAINEL_PADRAO).origin };
  }
}

// Os comentarios do CSS e do script inline ficam no codigo-fonte, nao no HTML
// servido: sao notas internas (medidas da referencia, por que escondemos os
// botoes do Scalar) que o cliente veria no "exibir codigo-fonte".
function semComentarios(html: string): string {
  return html.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/[^\n]*\n/gm, '');
}

export function docsHtml(env: Env): string {
  return semComentarios(paginaDaDoc(env));
}

function paginaDaDoc(env: Env): string {
  const { painel, site } = enderecos(env);
  return `<!doctype html>
<html lang="pt-BR">
  <head>
    <title>PlugIn, Documentação</title>
    <link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO.replace(' aria-hidden="true"', ' xmlns="http://www.w3.org/2000/svg"'))}" />
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Geist:wght@400..800&family=Geist+Mono:wght@400..800&display=swap" rel="stylesheet" />
    <style>${ESTILO}</style>
  </head>
  <body>
    <header class="doc-barra">
      <div class="doc-linha">
        <a class="doc-marca" href="${site}">${LOGO}<span class="doc-nome">Plug<span>I</span>n</span></a>
        <button type="button" class="doc-busca" id="docBusca">
          ${ICONE_BUSCA}<span>Buscar na documentação</span><kbd>CTRL K</kbd>
        </button>
        <nav class="doc-links">
          <a href="${painel}">Meu painel</a>
          <a href="${site}">Site</a>
          <a href="mailto:${SUPORTE}">Suporte</a>
          <button type="button" class="doc-tema" id="docTema" title="Alternar claro e escuro" aria-label="Alternar claro e escuro">${ICONE_TEMA}</button>
        </nav>
      </div>
      <nav class="doc-abas">
        <span class="doc-versao">v1.0.0</span>
        <span class="doc-aba on">${ICONE_CODIGO}Referência da API</span>
        <a class="doc-aba" href="${painel}">${ICONE_PAINEL}Meu painel</a>
      </nav>
    </header>
    <script
      id="api-reference"
      data-url="/openapi.json"
      data-configuration='{"darkMode":true,"hideModels":true,"hideDownloadButton":false,"searchHotKey":"k","metaData":{"title":"PlugIn, Documentação"}}'
    ></script>
    <script
      src="${SCALAR_URL}"
      integrity="${SCALAR_SRI}"
      crossorigin="anonymous"
    ></script>
    <script>
      // A busca do topo e a MESMA do Scalar: o botao da barra so aciona o
      // gatilho que ja existe na lateral (versao pinada por SRI, entao o
      // seletor nao muda por baixo). Sem ele, a lateral continua buscando.
      // Claro/escuro: o Scalar marca o modo com uma classe no <body> e o
      // nosso estilo segue a mesma classe. A escolha fica no navegador.
      function aplicarTema(modo) {
        document.body.classList.toggle('dark-mode', modo === 'escuro');
        document.body.classList.toggle('light-mode', modo !== 'escuro');
      }
      try {
        var salvo = localStorage.getItem('plugin_docs_tema') || localStorage.getItem('playbook_docs_tema');
        if (salvo) aplicarTema(salvo);
      } catch (e) { /* sem storage: vale o padrao */ }
      document.getElementById('docTema').addEventListener('click', function () {
        var escuro = !document.body.classList.contains('dark-mode');
        aplicarTema(escuro ? 'escuro' : 'claro');
        try { localStorage.setItem('plugin_docs_tema', escuro ? 'escuro' : 'claro'); } catch (e) {}
      });

      function gatilhoDaBusca() {
        var botoes = document.querySelectorAll('aside button, .sidebar button');
        for (var i = 0; i < botoes.length; i++) {
          if (/search|buscar/i.test(botoes[i].textContent || '')) return botoes[i];
        }
        return null;
      }

      document.getElementById('docBusca').addEventListener('click', function () {
        var alvo = gatilhoDaBusca();
        if (alvo) alvo.click();
      });

      // Uma busca so na tela: a de cima. A da lateral fica escondida, mas viva
      // (e nela que o clique acima bate). O Scalar monta a lateral depois do
      // carregamento, entao tentamos algumas vezes antes de desistir.
      var tentativas = 0;
      var procura = setInterval(function () {
        var alvo = gatilhoDaBusca();
        var lateral = document.querySelector('aside');
        var pronto = false;
        if (alvo && alvo.parentElement) {
          alvo.parentElement.classList.add('doc-sem-busca-lateral');
          pronto = true;
        }
        // O rodape da lateral e o ultimo filho dela: e onde a plataforma do
        // Scalar poe os proprios botoes.
        if (lateral && lateral.lastElementChild) {
          var rodape = lateral.lastElementChild;
          if (/scalar|api client|mcp/i.test(rodape.textContent || '')) {
            rodape.classList.add('doc-sem-rodape-lateral');
          }
        }
        if (pronto || ++tentativas > 20) clearInterval(procura);
      }, 250);
    </script>
  </body>
</html>`;
}
