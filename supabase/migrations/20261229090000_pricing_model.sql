-- Pricing model, decided 2026-12-29 (no VAT):
--   * Field Ops & Safety KES 2,500 / site / month; Pro KES 5,000 with the
--     WhatsApp assistant included. The paid add-on (4,000 / 7,000) is gone.
--   * Prepay: 3 months 5% off, 12 months 15% off.
--   * Multi-site: 10% off a site when its owner already has 2+ other active,
--     paid (non-trial) sites.
--   * Free trial: 14 days of full Pro (was 7).
--
-- subscription_price() is the single database definition of the price. The
-- app mirrors it in src/lib/pricing.ts, and src/test/pricingConsistency.test.ts
-- fails if the two disagree. The mpesa-stk-push function no longer has its
-- own copy: it asks quote_subscription().
--
-- Signatures of create_site_with_manual_payment() and
-- request_manual_subscription_payment() gain p_months, so the old versions are
-- dropped first (CREATE OR REPLACE would leave the old overload callable).
-- p_includes_bot is kept, and ignored, so a browser still running the previous
-- app build keeps working until it reloads.

-- 1. What each payment bought --------------------------------------------------

alter table public.subscription_payment
  add column months integer not null default 1
    constraint subscription_payment_months_check check (months in (1, 3, 12)),
  add column multi_site_discount boolean not null default false;

comment on column public.subscription_payment.months is
  'Months of subscription this payment buys: 1, 3 or 12.';
comment on column public.subscription_payment.multi_site_discount is
  'True when the 10% multi-site discount was applied (owner had 2+ other active paid sites at the time).';

-- 2. Price -------------------------------------------------------------------

-- Monthly price x months, less the prepay discount, less the multi-site
-- discount, rounded to the nearest KES 50. Null for an unknown tier or term.
create or replace function public.subscription_price(
  p_tier text,
  p_months integer,
  p_multi_site boolean
)
returns numeric
language sql
immutable
set search_path = public
as $$
  select round(
    (case p_tier when 'field_ops' then 2500 when 'pro' then 5000 end)
    * p_months
    * (case p_months when 1 then 100 when 3 then 95 when 12 then 85 end)
    * (case when p_multi_site then 90 else 100 end)
    / 500000.0
  ) * 50
$$;

comment on function public.subscription_price(text, integer, boolean) is
  'Subscription price in KES. Mirrored by subscriptionPrice() in src/lib/pricing.ts; pricingConsistency.test.ts keeps them in step.';

-- Does this owner qualify for the multi-site discount on a site? They need at
-- least 2 OTHER sites that are active, unexpired and not on a trial.
create or replace function public._owner_multi_site_eligible(p_owner uuid, p_site_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select count(*) >= 2
  from public.sites s
  where s.owner_id = p_owner
    and s.id is distinct from p_site_id
    and s.status = 'active'
    and not coalesce(s.is_trial, false)
    and s.subscription_end >= current_date
$$;

revoke execute on function public._owner_multi_site_eligible(uuid, uuid) from public, anon, authenticated;
grant execute on function public._owner_multi_site_eligible(uuid, uuid) to service_role;

-- 3. Quote: what the app shows before the contractor pays ---------------------

-- For an existing site (renewal) the tier comes from the site; for a new site
-- pass p_subscription_tier. Same calculation the payment functions use, so
-- the amount on screen is the amount recorded.
create or replace function public.quote_subscription(
  p_months integer default 1,
  p_site_id uuid default null,
  p_subscription_tier text default null
)
returns table(amount numeric, multi_site_discount boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_owner uuid := v_user_id;
  v_tier text := p_subscription_tier;
  v_multi boolean;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  if p_site_id is not null then
    if not (
      public.is_site_owner(p_site_id, v_user_id)
      or public.has_role(v_user_id, 'admin')
      or public.has_role(v_user_id, 'super_admin')
    ) then
      raise exception 'Not authorized for this site';
    end if;
    select s.subscription_tier, s.owner_id into v_tier, v_owner from public.sites s where s.id = p_site_id;
  end if;

  if v_tier is null or v_tier not in ('field_ops', 'pro') then
    raise exception 'Unknown subscription tier: %', v_tier;
  end if;
  if p_months is null or p_months not in (1, 3, 12) then
    raise exception 'Choose 1, 3 or 12 months';
  end if;

  v_multi := public._owner_multi_site_eligible(v_owner, p_site_id);
  return query select public.subscription_price(v_tier, p_months, v_multi), v_multi;
end;
$$;

revoke execute on function public.quote_subscription(integer, uuid, text) from public, anon;
grant execute on function public.quote_subscription(integer, uuid, text) to authenticated, service_role;

-- 4. New site + first payment --------------------------------------------------

drop function if exists public.create_site_with_manual_payment(text, text, text, boolean, text);

create function public.create_site_with_manual_payment(
  p_site_name text,
  p_location text default null,
  p_subscription_tier text default null,
  p_includes_bot boolean default false,   -- ignored: the assistant comes with Pro
  p_mpesa_receipt_number text default null,
  p_months integer default 1
)
returns table(site_id uuid, payment_id uuid)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_phone text;
  v_multi boolean;
  v_amount numeric;
  v_site_id uuid;
  v_payment_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  if p_subscription_tier is null or p_subscription_tier not in ('field_ops', 'pro') then
    raise exception 'Unknown subscription tier: %', p_subscription_tier;
  end if;

  if p_months is null or p_months not in (1, 3, 12) then
    raise exception 'Choose 1, 3 or 12 months';
  end if;

  if p_site_name is null or length(trim(p_site_name)) = 0 then
    raise exception 'Site name is required';
  end if;

  -- Payment number, falling back to the WhatsApp number when none is set.
  select coalesce(nullif(trim(coalesce(mpesa_phone_number, '')), ''), phone_number)
    into v_phone
    from public.profiles where id = v_user_id;
  if v_phone is null then
    raise exception 'Add a phone number to your profile before creating a site';
  end if;

  v_multi := public._owner_multi_site_eligible(v_user_id, null);
  v_amount := public.subscription_price(p_subscription_tier, p_months, v_multi);

  insert into public.sites (owner_id, site_name, location, subscription_tier, status)
  values (v_user_id, trim(p_site_name), nullif(trim(coalesce(p_location, '')), ''), p_subscription_tier, 'pending')
  returning id into v_site_id;

  insert into public.subscription_payment (
    site_id, amount, includes_bot, months, multi_site_discount, phone_number,
    checkout_request_id, payment_method, status, mpesa_receipt_number, initiated_by
  ) values (
    v_site_id, v_amount, p_subscription_tier = 'pro', p_months, v_multi, v_phone,
    'MANUAL-' || gen_random_uuid()::text, 'manual', 'pending', p_mpesa_receipt_number, v_user_id
  )
  returning id into v_payment_id;

  return query select v_site_id, v_payment_id;
end;
$$;

revoke execute on function public.create_site_with_manual_payment(text, text, text, boolean, text, integer) from public, anon;
grant execute on function public.create_site_with_manual_payment(text, text, text, boolean, text, integer) to authenticated;

-- 5. Renewal payment -----------------------------------------------------------

drop function if exists public.request_manual_subscription_payment(uuid, boolean, text);

create function public.request_manual_subscription_payment(
  p_site_id uuid,
  p_includes_bot boolean default false,   -- ignored: the assistant comes with Pro
  p_mpesa_receipt_number text default null,
  p_months integer default 1
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_tier text;
  v_owner uuid;
  v_phone text;
  v_multi boolean;
  v_amount numeric;
  v_payment_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  -- is_site_owner() deliberately, not owns_site(): an expired site's owner
  -- must still be able to pay their way back in.
  if not (
    public.is_site_owner(p_site_id, v_user_id)
    or public.has_role(v_user_id, 'admin')
    or public.has_role(v_user_id, 'super_admin')
  ) then
    raise exception 'Not authorized for this site';
  end if;

  if p_months is null or p_months not in (1, 3, 12) then
    raise exception 'Choose 1, 3 or 12 months';
  end if;

  select subscription_tier, owner_id into v_tier, v_owner from public.sites where id = p_site_id;
  if v_tier is null then
    raise exception 'Site not found';
  end if;

  -- Payment number, falling back to the WhatsApp number when none is set.
  select coalesce(nullif(trim(coalesce(mpesa_phone_number, '')), ''), phone_number)
    into v_phone
    from public.profiles where id = v_user_id;
  if v_phone is null then
    raise exception 'Add a phone number to your profile before reporting a payment';
  end if;

  v_multi := public._owner_multi_site_eligible(v_owner, p_site_id);
  v_amount := public.subscription_price(v_tier, p_months, v_multi);
  if v_amount is null then
    raise exception 'Unknown subscription tier: %', v_tier;
  end if;

  insert into public.subscription_payment (
    site_id, amount, includes_bot, months, multi_site_discount, phone_number,
    checkout_request_id, payment_method, status, mpesa_receipt_number, initiated_by
  ) values (
    p_site_id, v_amount, v_tier = 'pro', p_months, v_multi, v_phone,
    'MANUAL-' || gen_random_uuid()::text, 'manual', 'pending', p_mpesa_receipt_number, v_user_id
  )
  returning id into v_payment_id;

  return v_payment_id;
end;
$$;

revoke execute on function public.request_manual_subscription_payment(uuid, boolean, text, integer) from public, anon;
grant execute on function public.request_manual_subscription_payment(uuid, boolean, text, integer) to authenticated;

-- 6. Extending by the months paid ---------------------------------------------

drop function if exists public._extend_site_subscription(uuid, boolean);

create function public._extend_site_subscription(p_site_id uuid, p_includes_bot boolean, p_months integer default 1)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  select status into v_status from public.sites where id = p_site_id;

  if v_status = 'active' then
    update public.sites
    set subscription_end = (greatest(coalesce(subscription_end, current_date), current_date)
                            + make_interval(months => coalesce(p_months, 1)))::date,
        whatsapp_bot_enabled = p_includes_bot,
        is_trial = false
    where id = p_site_id;
  else
    -- Still pending: approve_site() starts the clock, using the months paid.
    update public.sites
    set whatsapp_bot_enabled = p_includes_bot
    where id = p_site_id;
  end if;
end;
$$;

revoke execute on function public._extend_site_subscription(uuid, boolean, integer) from public, anon, authenticated;

create or replace function public.confirm_manual_subscription_payment(
  p_payment_id uuid,
  p_mpesa_receipt_number text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_site_id uuid;
  v_includes_bot boolean;
  v_months integer;
  v_status text;
begin
  if v_user_id is null or not public.has_role(v_user_id, 'super_admin') then
    raise exception 'Only a super admin can confirm a manual payment';
  end if;

  select site_id, includes_bot, months, status into v_site_id, v_includes_bot, v_months, v_status
  from public.subscription_payment
  where id = p_payment_id and payment_method = 'manual'
  for update;

  if v_site_id is null then
    raise exception 'Manual payment not found';
  end if;

  if v_status <> 'pending' then
    return;
  end if;

  update public.subscription_payment
  set status = 'completed',
      mpesa_receipt_number = coalesce(p_mpesa_receipt_number, mpesa_receipt_number),
      completed_at = now()
  where id = p_payment_id;

  perform public._extend_site_subscription(v_site_id, v_includes_bot, v_months);
end;
$$;

create or replace function public.complete_subscription_payment(
  p_checkout_request_id text,
  p_status text,
  p_mpesa_receipt_number text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_site_id uuid;
  v_current_status text;
  v_includes_bot boolean;
  v_months integer;
begin
  if p_status not in ('completed', 'failed') then
    raise exception 'p_status must be completed or failed, got %', p_status;
  end if;

  select site_id, status, includes_bot, months into v_site_id, v_current_status, v_includes_bot, v_months
  from public.subscription_payment
  where checkout_request_id = p_checkout_request_id
  for update;

  if v_site_id is null then
    raise exception 'No subscription_payment found for checkout_request_id %', p_checkout_request_id;
  end if;

  if v_current_status <> 'pending' then
    return;
  end if;

  update public.subscription_payment
  set status = p_status,
      mpesa_receipt_number = p_mpesa_receipt_number,
      completed_at = now()
  where checkout_request_id = p_checkout_request_id;

  if p_status = 'completed' then
    perform public._extend_site_subscription(v_site_id, v_includes_bot, v_months);
  end if;
end;
$$;

-- 7. Approval starts the clock for every month paid before approval -----------

create or replace function public.approve_site(p_site_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_status text;
  v_months integer;
begin
  if v_user_id is null or not (
    public.has_role(v_user_id, 'admin') or public.has_role(v_user_id, 'super_admin')
  ) then
    raise exception 'Only an admin can approve a site';
  end if;

  select status into v_status from public.sites where id = p_site_id;
  if v_status is null then
    raise exception 'Site not found';
  end if;
  if v_status <> 'pending' then
    raise exception 'Site is not pending approval';
  end if;

  -- A pending site has never been active, so every completed payment on it
  -- was made before approval and counts towards the first period.
  select sum(months) into v_months
  from public.subscription_payment
  where site_id = p_site_id and status = 'completed';

  if v_months is null then
    raise exception 'Cannot approve: no confirmed payment on file for this site';
  end if;

  update public.sites
  set status = 'active',
      approved_by = v_user_id,
      approved_at = now(),
      subscription_start = current_date,
      subscription_end = (current_date + make_interval(months => v_months))::date,
      -- A Field Ops site gets the assistant free for its first 14 days, the
      -- same length as the free trial (TRIAL_DAYS in src/lib/pricing.ts).
      -- Pro has it anyway.
      whatsapp_bot_free_until = (current_date + interval '14 days')::date
  where id = p_site_id;
end;
$$;

-- 8. The assistant comes with Pro ---------------------------------------------

-- Pro (including the Pro trial) always has it. whatsapp_bot_enabled still
-- covers Field Ops sites that paid for the old add-on, until their next
-- renewal, and whatsapp_bot_free_until keeps the free first 14 days.
create or replace function public.site_whatsapp_bot_active(_site_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.sites s
    where s.id = _site_id
      and s.status = 'active'
      and s.subscription_end >= current_date
      and (
        s.subscription_tier = 'pro'
        or s.whatsapp_bot_enabled
        or (s.whatsapp_bot_free_until is not null and s.whatsapp_bot_free_until >= current_date)
      )
  )
$$;

comment on function public.site_whatsapp_bot_active(uuid) is
  'True when this site may use the WhatsApp assistant: subscription active and unlapsed, and the site is Pro (assistant included), or still has the old paid add-on (whatsapp_bot_enabled), or is inside its free first month (whatsapp_bot_free_until). Used by bot_query_site_data().';

-- 9. 14-day trial ---------------------------------------------------------------

create or replace function public.start_trial_site(
  p_site_name text,
  p_location text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_trial_used timestamptz;
  v_phone text;
  v_site_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  if p_site_name is null or length(trim(p_site_name)) = 0 then
    raise exception 'Site name is required';
  end if;

  select trial_used_at, phone_number into v_trial_used, v_phone
    from public.profiles where id = v_user_id;

  if v_trial_used is not null then
    raise exception 'You have already used your free trial';
  end if;

  if v_phone is null or trim(v_phone) = '' then
    raise exception 'Add your phone number in Settings before starting the trial';
  end if;

  insert into public.sites (
    owner_id, site_name, location, subscription_tier, status,
    whatsapp_bot_enabled, subscription_start, subscription_end,
    is_trial, approved_at
  ) values (
    v_user_id,
    trim(p_site_name),
    nullif(trim(coalesce(p_location, '')), ''),
    'pro',
    'active',
    false,
    current_date,
    (current_date + interval '14 days')::date,
    true,
    now()
  )
  returning id into v_site_id;

  update public.profiles set trial_used_at = now() where id = v_user_id;

  return v_site_id;
end;
$$;
