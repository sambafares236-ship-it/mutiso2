-- READ-ONLY. Lists subscription payments made while the app showed the wrong
-- prices (base KES 3,000 / 6,000), so the owner can review who may have paid
-- more than the database recorded. Changes nothing: run it, then read it.
--
-- Background: from commit 9eaa896 (2026-08-09) the app and the M-Pesa STK
-- function priced base plans at 3,000 / 6,000, while the database functions
-- that record manual payments kept 2,500 / 5,000. With-bot prices (4,000 /
-- 7,000) matched everywhere, so only base-plan payments are affected.
--   * manual payments: the contractor was told 3,000/6,000 and sent that via
--     M-Pesa, but the row records 2,500/5,000. Compare against the M-Pesa
--     statement using mpesa_receipt_number.
--   * STK payments: charged and recorded at 3,000/6,000 directly.
-- The 2026-08-09 cutoff is the commit date; the deploy may have been later.
-- Tier is the site's current tier, which may differ from its tier at payment
-- time if it was changed since.
begin transaction read only;

select
  sp.initiated_at at time zone 'Africa/Nairobi'           as paid_at_nairobi,
  s.site_name                                              as site,
  p.full_name                                              as contractor,
  p.phone_number                                           as contractor_phone,
  s.subscription_tier                                      as tier_now,
  sp.includes_bot,
  sp.payment_method,
  sp.status,
  sp.mpesa_receipt_number,
  sp.amount                                                as amount_recorded,
  case when s.subscription_tier = 'pro' then 6000 else 3000 end as app_showed,
  case when s.subscription_tier = 'pro' then 5000 else 2500 end as correct_price,
  case
    when sp.payment_method = 'manual'
      then 'may have sent ' || (case when s.subscription_tier = 'pro' then 6000 else 3000 end)
           || ', recorded ' || sp.amount
    else 'charged ' || sp.amount || ' by STK'
  end                                                      as note
from public.subscription_payment sp
join public.sites s    on s.id = sp.site_id
left join public.profiles p on p.id = s.owner_id
where sp.initiated_at >= timestamptz '2026-08-09 00:00:00+03'
  -- End of the window: set to when the 2,500 / 5,000 fix went live. Until
  -- then, now() includes everything. Later payments are priced correctly.
  and sp.initiated_at < now()
  and sp.includes_bot = false
order by sp.initiated_at;

rollback;
