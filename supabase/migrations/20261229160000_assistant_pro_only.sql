-- The WhatsApp assistant is Pro only (owner decision 2026-12-29).
--
-- "Once a user pays for Pro the assistant is automatic. If it's Field Ops, no
-- assistant." Pro already included it with nothing to switch on. Two older
-- rules still gave Field Ops sites the assistant:
--   whatsapp_bot_enabled     the old paid add-on flag
--   whatsapp_bot_free_until  14 free days that approve_site() gave every newly
--                            approved site
-- site_whatsapp_bot_active() now checks the tier only, and approve_site() no
-- longer sets the free window. Both columns stay (no data is changed) but are
-- no longer read. On prod when this shipped: one active site, on Pro, so no
-- customer lost the assistant. The free trial is Pro, so it keeps the assistant.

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
      and s.subscription_tier = 'pro'
  )
$$;

comment on function public.site_whatsapp_bot_active(uuid) is
  'True when this site may use the WhatsApp assistant: an active, unlapsed Pro site (including the Pro trial). Field Ops never has it. whatsapp_bot_enabled and whatsapp_bot_free_until are no longer read.';

CREATE OR REPLACE FUNCTION public.approve_site(p_site_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
      subscription_end = (current_date + make_interval(months => v_months))::date
      -- No free assistant window: the assistant is Pro only (2026-12-29).
  where id = p_site_id;
end;
$function$;
