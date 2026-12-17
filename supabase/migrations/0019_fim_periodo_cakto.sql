-- Propaga o fim do acesso pago para a verificacao feita em cada chamada da API.
create or replace function public.sync_tenant_billing_grace() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    update tenants set billing_grace_until = null where id = old.tenant_id;
    return old;
  end if;
  update tenants set billing_grace_until = case
    when new.status = 'overdue' then new.grace_until
    when new.provider = 'cakto' and new.status = 'canceled' then coalesce(new.access_until, now())
  end where id = new.tenant_id;
  return new;
end;
$$;

drop trigger sync_billing_grace on public.billing_subscriptions;
create trigger sync_billing_grace after insert or delete or update of status, grace_until, access_until, provider
  on public.billing_subscriptions for each row execute function public.sync_tenant_billing_grace();

update public.tenants t
set billing_grace_until = coalesce(b.access_until, now())
from public.billing_subscriptions b
where t.id = b.tenant_id and b.provider = 'cakto' and b.status = 'canceled';
