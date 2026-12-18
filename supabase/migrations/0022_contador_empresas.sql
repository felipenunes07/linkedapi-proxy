-- Migration 0021. Pagina de empresa ganha contador proprio (company_views).
--
-- Antes, abrir empresa consumia o limite de perfis (profile_views): enriquecer
-- um lead (perfil + empresa) gastava 2 e a cota de 80 virava 40 leads por dia.
-- Agora perfil e empresa tem 100 por dia cada (src/lib/limits.ts). Sem esta
-- migration o historico de company_views falha (em silencio, e best-effort) e
-- o painel mostra zero; o limite em si continua valendo, porque vive no KV.

alter table usage_daily drop constraint if exists usage_daily_action_check;
alter table usage_daily
  add constraint usage_daily_action_check
  check (action in (
    'messages',
    'invitations',
    'profile_views',
    'company_views',
    'search_results',
    'network_reads',
    'content_reads',
    'invitation_responses',
    'reactions',
    'comments',
    'posts',
    'chat_actions'
  ));
