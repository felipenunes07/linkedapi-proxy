-- Migration 0015. Segundo gateway de cobranca (Cakto) ao lado do Asaas.
--
-- Quem VENDE e configuracao do Worker (PAYMENT_PROVIDER). Quem COBRA um
-- vinculo e esta coluna: trocar o gateway de venda nao migra ninguem, e cada
-- assinatura continua sendo cancelada e consultada onde nasceu. Linhas
-- existentes sao todas do Asaas (default).
--
-- Cakto (docs.cakto.com.br):
--   cakto_ref              valor opaco que pomos no link do checkout
--                          (?callback=) e que volta em todo webhook de pedido.
--                          E a ancora do 1o pagamento. Unico.
--   cakto_subscription_id  id da assinatura, revelado no 1o pagamento. Ancora
--                          das renovacoes (que podem vir sem callback). Unico.
--   cakto_order_id         pedido do 1o pagamento (reembolso e suporte).
--
-- IMPORTANTE: aplicar ANTES do deploy do Worker desta branch. O codigo filtra
-- e le `provider` (faxina, painel, webhook); sem a coluna essas consultas
-- falham.

alter table billing_subscriptions
  add column if not exists provider text not null default 'asaas';

do $$ begin
  alter table billing_subscriptions
    add constraint billing_subscriptions_provider_check
    check (provider in ('asaas', 'cakto'));
exception when duplicate_object then null;
end $$;

alter table billing_subscriptions add column if not exists cakto_ref text;
alter table billing_subscriptions add column if not exists cakto_subscription_id text;
alter table billing_subscriptions add column if not exists cakto_order_id text;

create unique index if not exists billing_subscriptions_cakto_ref_uidx
  on billing_subscriptions(cakto_ref)
  where cakto_ref is not null;

create unique index if not exists billing_subscriptions_cakto_subscription_uidx
  on billing_subscriptions(cakto_subscription_id)
  where cakto_subscription_id is not null;
