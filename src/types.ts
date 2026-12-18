// Bindings do Worker (secrets + vars). Ver .dev.vars.example.
// IMPORTANT: UNIPILE_* e SUPABASE_SERVICE_ROLE_KEY sao segredos: so no servidor.
export interface Env {
  // Vars nao secretas
  ENVIRONMENT: string;

  // Segredos (Worker secrets / .dev.vars) - nunca expor ao cliente
  UNIPILE_DSN: string;
  UNIPILE_MASTER_TOKEN: string;
  // Prazo da origem em ms (opcional; padrao em lib/unipile.ts).
  UNIPILE_TIMEOUT_MS?: string;
  // Supabase: a service role key contorna a RLS; vive so no servidor.
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;

  // Rate limit (Marco 3): contador por chave por janela. Binding declarado no
  // wrangler.jsonc. Sem ele, as rotas de escrita respondem 500 (nao seguimos
  // sem protecao, regra inviolavel #4).
  RATE_LIMIT: KVNamespace;

  // Fase 2 (opcionais; cada rota que depende de um deles FALHA FECHADO se o
  // secret nao estiver configurado):
  // Secret do hook de status de conta (registrado na origem via webhook:register).
  ACCOUNT_STATUS_HOOK_SECRET?: string;
  // Secret do hook de mensagem recebida (idem).
  MESSAGE_HOOK_SECRET?: string;
  // Secret do hook de conexao nova (webhook `users` da origem, F2.43; idem).
  USERS_HOOK_SECRET?: string;
  // Token que o Asaas devolve no header asaas-access-token do webhook de cobranca.
  ASAAS_HOOK_TOKEN?: string;
  // Chave da API do Asaas (conta financeira). Sem ela, POST /checkout responde
  // 404: a superficie de cobranca desligada nem aparece. Segredo: so no
  // servidor, nunca em log nem em resposta.
  ASAAS_API_KEY?: string;
  // Base da API do Asaas. Default = producao. Aponte para
  // https://api-sandbox.asaas.com/v3 em dev, senao `npm run dev` cria cobranca
  // REAL (achado I6 do review do F2.14).
  ASAAS_BASE_URL?: string;
  // Qual gateway abre checkout NOVO: 'asaas' (padrao, sem a variavel) ou
  // 'cakto'. Valor desconhecido desliga o checkout (404). Vinculos existentes
  // seguem no gateway em que nasceram (coluna billing_subscriptions.provider).
  PAYMENT_PROVIDER?: string;
  // Cakto (so docs.cakto.com.br). Credencial OAuth da API (cancelar e consultar
  // assinatura), oferta mensal cujo link e o checkout, e o secret do webhook
  // (fields.secret ao registrar). Segredos: so no servidor. Sem os quatro, a
  // Cakto nao vende.
  CAKTO_CLIENT_ID?: string;
  CAKTO_CLIENT_SECRET?: string;
  CAKTO_OFFER_ID?: string;
  CAKTO_MONTHLY_CHECKOUT_SLUG?: string;
  CAKTO_ANNUAL_OFFER_ID?: string;
  ANNUAL_PLAN_PRICE_BRL?: string;
  CAKTO_WEBHOOK_SECRET?: string;
  // Preco mensal por seat, em BRL (default 67).
  PLAN_PRICE_BRL?: string;
  // Chave da API administrativa (operador). Sem ela, /admin nao existe (404).
  ADMIN_API_KEY?: string;
  // Capacidade de seats do piso da conta-mestra (default 10).
  SEAT_CAP?: string;
  // URL publica do Worker (para a reconexao automatizada montar o notify_url
  // do link de reconexao; mesma variavel dos scripts). Sem ela, a automacao de
  // link nao roda (so a notificacao de desconexao).
  PUBLIC_BASE_URL?: string;

  // Painel do cliente (F2.20). URL https da pagina do painel na landing: o
  // link dos e-mails e o redirect do wizard de conexao apontam para ela.
  PORTAL_URL?: string;
  // Dominio proprio da tela de conexao (F2.30). So o HOST, sem esquema nem
  // barra (ex.: auth.suamarca.com.br). Com ele, o link do wizard sai no NOSSO
  // dominio e o cliente nunca ve a origem. Exige o CNAME para
  // account.unipile.com e o certificado emitido pela Unipile (ver
  // ACOES-HUMANAS.md); sem isso configurado, o link continua saindo no
  // dominio da origem, que funciona igual.
  UNIPILE_AUTH_HOST?: string;
  // E-mail transacional (Resend). Opcionais: sem os dois nada e enviado e o
  // onboarding segue pelo link que o checkout ja mostra na tela.
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
}

// Acoes sujeitas a rate limit. Na V1 eram so as escritas que restringem contas
// no LinkedIn (enviar mensagem, enviar convite). Na expansao (F2.41) entra
// cada familia de chamada que toca o LinkedIn ao vivo; ver lib/limits.ts.
// Ler conversa (chats, mensagens, participantes) segue sem limite.
export type RateLimitAction =
  | 'messages'
  | 'invitations'
  | 'profile_views'
  | 'company_views'
  | 'search_results'
  | 'network_reads'
  | 'content_reads'
  | 'invitation_responses'
  | 'reactions'
  | 'comments'
  | 'posts'
  | 'chat_actions';

// Corpo aceito por POST /v1/messages. IMPORTANT: nao ha campo account_id aqui;
// se o cliente mandar um, e ignorado (o valor real vem do tenant, no servidor).
export interface SendMessageRequest {
  chat_id: string;
  text: string;
}

// Corpo aceito por POST /v1/invitations. Igual a mensagem: nao ha account_id
// aqui; o convite parte SEMPRE da conta do tenant resolvida no servidor.
// `provider_id` e o id interno do destinatario no LinkedIn (via Unipile).
export interface SendInvitationRequest {
  provider_id: string;
  message?: string;
}

// Tenant resolvido a partir da API key autenticada.
export interface Tenant {
  tenantId: string;
  // account_id da conta-mestra Unipile vinculada a este tenant.
  // Resolvido SEMPRE no servidor, nunca vindo do request.
  unipileAccountId: string;
  // Limites diarios efetivos (override por tenant, fase 2; default do plano
  // basico quando NULL no banco). Resolvidos no servidor junto com o tenant.
  limits: Record<RateLimitAction, number>;
  // Hash da chave usada nesta request (para rotacao/last_used_at; o valor em
  // claro nunca fica no contexto).
  keyHash: string;
  // Tenant DONO da chave. E o mesmo que tenantId, salvo quando a request pede
  // outra conta do grupo com `account_id` (F2.42): ai tenantId e o da conta
  // escolhida (limite, cota, webhook) e keyTenantId segue sendo o da chave
  // (rotacao, last_used_at).
  keyTenantId: string;
  // O `account_id` publico (acc_...) quando a request escolheu OUTRA conta do
  // grupo; null quando age a conta da propria chave. Para links que a
  // resposta devolve (ex.: download de anexo) repetirem a escolha.
  accountIdEscolhido: string | null;
}

// Variaveis por-request do Hono (context.var).
export interface Variables {
  tenant: Tenant;
}
