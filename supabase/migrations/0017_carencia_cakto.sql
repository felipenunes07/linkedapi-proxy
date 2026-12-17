alter table public.billing_subscriptions
  add column last_cakto_payment_at timestamptz,
  add column grace_until timestamptz,
  add column reminder_day integer not null default 0 check (reminder_day between 0 and 5);

create function public.pause_expired_cakto_accounts() returns void
language sql set search_path = public as $$
  with expired as (
    select tenant_id from billing_subscriptions
    where provider = 'cakto' and status = 'overdue' and grace_until <= now()
    for update
  )
  update connected_accounts a set status = 'paused'
  from expired where a.tenant_id = expired.tenant_id and a.status = 'active';
$$;
revoke all on function public.pause_expired_cakto_accounts() from public, anon, authenticated;
grant execute on function public.pause_expired_cakto_accounts() to service_role;
alter table public.tenants add column billing_grace_until timestamptz;

create function public.sync_tenant_billing_grace() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    update tenants set billing_grace_until = null where id = old.tenant_id;
    return old;
  end if;
  update tenants set billing_grace_until = case when new.status = 'overdue' then new.grace_until end
    where id = new.tenant_id;
  return new;
end;
$$;
create trigger sync_billing_grace after insert or delete or update of status, grace_until
  on public.billing_subscriptions for each row execute function public.sync_tenant_billing_grace();
