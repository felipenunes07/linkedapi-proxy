create function public.reserve_cakto_checkout(
  p_tenant uuid, p_ref text, p_period text, p_offer text, p_price numeric,
  p_cap integer, p_master_ids text[]
) returns table(reserved boolean)
language plpgsql set search_path = public as $$
declare occupied integer;
begin
  perform pg_advisory_xact_lock(1954002010);
  with linked as (
    select tenant_id, unipile_account_id from connected_accounts
    where provider='linkedin' and status in ('active','paused','disconnected')
  ), accounts as (
    select unnest(p_master_ids) as id union select unipile_account_id from linked
  ), awaiting_account as (
    select distinct b.tenant_id from billing_subscriptions b
    where (b.status='active' or (b.status='pending' and b.created_at > now()-interval '1 hour')
      or (b.status='overdue' and b.grace_until > now())
      or (b.status='canceled' and b.access_until > now()))
      and not exists(select 1 from linked l where l.tenant_id=b.tenant_id)
  )
  select (select count(*) from accounts)+(select count(*) from awaiting_account) into occupied;
  if occupied >= p_cap then return query select false; return; end if;
  insert into billing_subscriptions(tenant_id,provider,cakto_ref,billing_period,cakto_offer_id,plan_price_brl,status)
  values(p_tenant,'cakto',p_ref,p_period,p_offer,p_price,'pending');
  return query select true;
end;
$$;

revoke all on function public.reserve_cakto_checkout(uuid,text,text,text,numeric,integer,text[]) from public, anon, authenticated;
grant execute on function public.reserve_cakto_checkout(uuid,text,text,text,numeric,integer,text[]) to service_role;
