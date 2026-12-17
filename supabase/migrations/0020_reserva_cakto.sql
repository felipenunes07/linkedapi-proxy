alter table public.billing_subscriptions add column return_reserved_until timestamptz;

create function public.reserve_cakto_checkout(
  p_tenant uuid, p_ref text, p_period text, p_offer text, p_price numeric,
  p_cap integer, p_master_ids text[], p_return boolean default false
) returns table(reserved boolean, checkout_ref text, offer_id text)
language plpgsql set search_path = public as $$
declare occupied integer; already_counted boolean; previous billing_subscriptions%rowtype;
begin
  if p_cap is null or p_cap < 0 or p_master_ids is null then raise exception 'invalid_capacity'; end if;
  perform pg_advisory_xact_lock(1954002010);
  if p_return then
    select * into previous from billing_subscriptions
      where tenant_id=p_tenant and provider='cakto' and status='canceled' for update;
    if not found then return; end if;
    if previous.return_reserved_until > now() and previous.return_ref is not null then
      return query select true, previous.return_ref, previous.return_offer_id; return;
    end if;
  end if;
  with linked as (
    select tenant_id, unipile_account_id from connected_accounts
    where provider='linkedin' and status in ('active','paused','disconnected')
  ), accounts as (
    select unnest(p_master_ids) as id union select unipile_account_id from linked
  ), awaiting_account as (
    select distinct b.tenant_id from billing_subscriptions b
    where (b.status='active' or (b.status='pending' and b.created_at > now()-interval '1 hour')
      or (b.status='overdue' and b.grace_until > now())
      or (b.status='canceled' and (b.access_until > now() or b.return_reserved_until > now())))
      and not exists(select 1 from linked l where l.tenant_id=b.tenant_id)
  )
  select (select count(*) from accounts)+(select count(*) from awaiting_account),
    exists(select 1 from linked where tenant_id=p_tenant) or exists(select 1 from awaiting_account where tenant_id=p_tenant)
    into occupied, already_counted;
  if occupied >= p_cap and not already_counted then return query select false, null::text, null::text; return; end if;
  if p_return then
    update billing_subscriptions set
      return_ref=coalesce(previous.return_ref,p_ref), return_offer_id=coalesce(previous.return_offer_id,p_offer),
      return_price_brl=coalesce(previous.return_price_brl,p_price), return_reserved_until=now()+interval '1 hour'
      where tenant_id=p_tenant;
    return query select true, coalesce(previous.return_ref,p_ref), coalesce(previous.return_offer_id,p_offer);
    return;
  end if;
  insert into billing_subscriptions(tenant_id,provider,cakto_ref,billing_period,cakto_offer_id,plan_price_brl,status)
  values(p_tenant,'cakto',p_ref,p_period,p_offer,p_price,'pending');
  return query select true,p_ref,p_offer;
end;
$$;

revoke all on function public.reserve_cakto_checkout(uuid,text,text,text,numeric,integer,text[],boolean) from public, anon, authenticated;
grant execute on function public.reserve_cakto_checkout(uuid,text,text,text,numeric,integer,text[],boolean) to service_role;
