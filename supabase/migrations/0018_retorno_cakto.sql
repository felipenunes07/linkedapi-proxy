alter table public.billing_subscriptions
  add column return_ref text unique,
  add column return_offer_id text,
  add column return_price_brl numeric check (return_price_brl > 0);
