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
--      Sessao recem-aberta por link troca a senha sem informar a atual.
--   3. find_portal_passwords: candidatos do login numa consulta so, com o
--      e-mail no corpo (nunca no query string), exista ou nao a conta.
--   4. portal_password_attempt: conta a tentativa de forma atomica. O KV e
--      eventualmente consistente e sozinho nao segura forca bruta em paralelo.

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

alter table portal_tokens add column if not exists verified_at timestamptz;

create or replace function find_portal_passwords(p_email text)
returns table (
  tenant_id uuid,
  group_id uuid,
  password_hash text,
  status text,
  access_until timestamptz
)
language sql
stable
security invoker
set search_path = public
as $$
  select t.id, p.group_id, p.password_hash, b.status, b.access_until
  from tenants t
  join portal_passwords p on p.group_id = coalesce(t.group_id, t.id)
  join billing_subscriptions b on b.tenant_id = t.id
  where t.contact_email = lower(trim(p_email))
    and t.status = 'active'
    and b.status in ('active', 'overdue', 'canceled')
  order by t.created_at desc
  limit 20;
$$;

revoke execute on function find_portal_passwords(text) from public, anon, authenticated;
grant execute on function find_portal_passwords(text) to service_role;

create or replace function portal_password_attempt(p_group uuid, p_max integer)
returns table (allowed boolean)
language sql
security invoker
set search_path = public
as $$
  update portal_passwords p
  set failed_count = case
        when p.failed_day = (now() at time zone 'utc')::date then p.failed_count + 1
        else 1
      end,
      failed_day = (now() at time zone 'utc')::date
  where p.group_id = p_group
  returning p.failed_count <= p_max;
$$;

revoke execute on function portal_password_attempt(uuid, integer) from public, anon, authenticated;
grant execute on function portal_password_attempt(uuid, integer) to service_role;
