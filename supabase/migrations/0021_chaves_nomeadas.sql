-- Migration 0021. Varias chaves por conta (F2.47). A tabela api_keys ja
-- aceitava N linhas por tenant; o que faltava para o cliente separar chave por
-- software (n8n, Claude, CRM) era nome, validade e data da revogacao.
--
-- name        rotulo dado pelo cliente; as chaves que ja existem viram
--             "Chave principal" (mesmo nome do default, para scripts antigos)
-- key_hint    os 4 ultimos caracteres do valor, para o cliente reconhecer a
--             chave na lista. 16 bits de 256: nao ajuda a adivinhar a chave.
-- expires_at  validade opcional; NULL = nao expira. O auth recusa a vencida.
-- revoked_at  quando foi revogada (status continua sendo a fonte da verdade)
--
-- last_used_at ja existe (0005).

alter table api_keys add column if not exists name text;
alter table api_keys add column if not exists key_hint text;
alter table api_keys add column if not exists expires_at timestamptz;
alter table api_keys add column if not exists revoked_at timestamptz;

update api_keys set name = 'Chave principal' where name is null;
alter table api_keys alter column name set default 'Chave principal';
alter table api_keys alter column name set not null;

do $$ begin
  alter table api_keys
    add constraint api_keys_name_check
    check (char_length(name) between 1 and 60);
exception
  when duplicate_object then null;
end $$;
