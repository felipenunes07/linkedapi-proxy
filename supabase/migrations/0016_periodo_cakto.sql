alter table public.billing_subscriptions
  add column billing_period text not null default 'monthly' check (billing_period in ('monthly', 'annual')),
  add column cakto_offer_id text,
  add column plan_price_brl numeric check (plan_price_brl > 0);
