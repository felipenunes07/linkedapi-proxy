-- Migration 0023. Senha opcional do painel (F2.48).
--
-- O link por e-mail continua valendo e e a recuperacao de quem esqueceu a
-- senha. APLICAR ANTES do deploy do Worker: a sessao nova grava verified_at.
--
--   1. portal_passwords: uma senha por GRUPO de assentos (coalesce(group_id,
--      id) do tenant), so o hash. Nunca por e-mail: o e-mail do checkout nao e
--      verificado, e quem pagasse com o e-mail da vitima mexeria na senha dela.
--      Sem FK pelo mesmo motivo de tenants.group_id (0011).
--   2. portal_tokens.verified_at: quando a sessao nasceu de um link do e-mail.
--      So ela cria a senha, ou troca sem informar a atual.
--   3. O bcrypt roda AQUI e nao no Worker, que no plano gratuito tem 10 ms de
--      CPU por chamada. O banco nunca ve a senha: recebe o SHA-256 dela, o que
--      tambem evita o corte do bcrypt em 72 bytes.
--   4. check_portal_password conta a tentativa e confere na mesma transacao. O
--      KV e eventualmente consistente e sozinho nao segura forca bruta.

create extension if not exists pgcrypto;

create table if not exists portal_passwords (
  group_id       uuid primary key,
  password_hash  text not null,
  failed_count   integer not null default 0,
  failed_day     date,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

alter table portal_passwords enable row level security;
revoke all on portal_passwords from anon, authenticated;
-- Explicito: o Supabase deixou de liberar tabela nova para a API sozinho.
grant select, insert, update, delete on portal_passwords to service_role;

alter table portal_tokens add column if not exists verified_at timestamptz;

-- Contas pagas do e-mail que tem senha. E-mail no corpo, nunca no query string.
create or replace function find_portal_passwords(p_email text)
returns table (tenant_id uuid, group_id uuid, status text, access_until timestamptz)
language sql
stable
security invoker
set search_path = public
as $$
  select t.id, p.group_id, b.status, b.access_until
  from tenants t
  join portal_passwords p on p.group_id = coalesce(t.group_id, t.id)
  join billing_subscriptions b on b.tenant_id = t.id
  where t.contact_email = lower(trim(p_email))
    and t.status = 'active'
    and b.status in ('active', 'overdue', 'canceled')
  order by t.created_at desc
  limit 20;
$$;

-- Devolve a versao da senha (updated_at) se confere, NULL se nao. Grupo sem
-- senha custa o mesmo bcrypt: o tempo nao diz quais contas tem senha.
create or replace function check_portal_password(p_group uuid, p_digest text, p_max integer)
returns table (version timestamptz)
language plpgsql
volatile
security invoker
set search_path = public, extensions
as $$
declare
  hoje date := (now() at time zone 'utc')::date;
  linha portal_passwords%rowtype;
  confere boolean;
begin
  update portal_passwords p
  set failed_count = case when p.failed_day = hoje then p.failed_count + 1 else 1 end,
      failed_day = hoje
  where p.group_id = p_group
  returning p.* into linha;

  if linha.group_id is null then
    perform crypt(p_digest, gen_salt('bf', 11));
    return query select null::timestamptz;
    return;
  end if;

  confere := crypt(p_digest, linha.password_hash) = linha.password_hash;
  if confere and linha.failed_count <= p_max then
    update portal_passwords p set failed_count = 0 where p.group_id = p_group;
    return query select linha.updated_at;
  else
    return query select null::timestamptz;
  end if;
end;
$$;

create or replace function set_portal_password(p_group uuid, p_digest text)
returns void
language sql
volatile
security invoker
set search_path = public, extensions
as $$
  insert into portal_passwords (group_id, password_hash)
  values (p_group, crypt(p_digest, gen_salt('bf', 11)))
  on conflict (group_id) do update
    set password_hash = excluded.password_hash,
        failed_count = 0,
        updated_at = clock_timestamp();
$$;

revoke execute on function find_portal_passwords(text) from public, anon, authenticated;
revoke execute on function check_portal_password(uuid, text, integer) from public, anon, authenticated;
revoke execute on function set_portal_password(uuid, text) from public, anon, authenticated;
grant execute on function find_portal_passwords(text) to service_role;
grant execute on function check_portal_password(uuid, text, integer) to service_role;
grant execute on function set_portal_password(uuid, text) to service_role;
