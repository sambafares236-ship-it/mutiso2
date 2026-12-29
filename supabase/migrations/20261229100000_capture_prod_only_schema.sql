-- Captures schema that exists on prod but was never written as a migration.
--
-- Two features shipped app code without their database changes being saved
-- here: heavy-equipment time tracking (ce818f2: tool_usage_session /
-- tool_usage_event, tool_inventory.cost_per_hour / is_active, the
-- start/pause/resume/stop_usage_session RPCs, changed checkout_tool /
-- return_tool, plant-only tool policies) and subcontractor compliance and
-- payments (9eaa896: subcontractor_payment, nca_class / nca_expiry,
-- subcontractor_work_order.value, generate_subcontractor_payment(),
-- subcontractor_is_compliant(), the work-order approval lock, and the
-- policies on subcontractors, work orders and variation orders).
--
-- Generated on 2026-12-29 from prod's own catalog (read-only:
-- pg_get_functiondef, pg_get_constraintdef, pg_policies, pg_get_triggerdef),
-- so every definition is exactly what prod runs. Written to be idempotent:
-- on dev it creates everything; on prod, where it all exists, it changes
-- nothing. Policies on the affected tables are reset to prod's set, which
-- also removes older dev-only policies prod had replaced.
--
-- Function grants are left at Postgres/Supabase defaults, which is what prod
-- has. Several of these SECURITY DEFINER functions are therefore executable
-- by anon; each checks auth.uid() itself, but tightening the grants is a
-- separate follow-up (see ISSUES.md).

-- 1. Columns added to existing tables
alter table public.subcontractor_work_order add column if not exists value numeric;
alter table public.subcontractor add column if not exists nca_class text;
alter table public.subcontractor add column if not exists nca_expiry date;
alter table public.tool_inventory add column if not exists cost_per_hour numeric;
alter table public.tool_inventory add column if not exists is_active boolean not null default true;

-- 2. New tables
create table if not exists public.subcontractor_payment (
  id uuid not null default gen_random_uuid(),
  site_id uuid not null,
  subcontractor_id uuid not null,
  work_order_id uuid,
  payment_number integer not null,
  work_completed_value numeric not null,
  retention_percentage numeric not null default 0,
  retention_amount numeric not null,
  previous_payments_total numeric not null default 0,
  net_amount_due numeric not null,
  withholding_tax_flag boolean not null default false,
  status text not null default 'draft'::text,
  actual_cost_id uuid,
  certified_by uuid,
  certified_at timestamp with time zone,
  created_by uuid not null,
  created_at timestamp with time zone not null default now()
);

create table if not exists public.tool_usage_event (
  id uuid not null default gen_random_uuid(),
  session_id uuid not null,
  event_type text not null,
  event_at timestamp with time zone not null default now(),
  meter_reading numeric,
  logged_by uuid not null
);

create table if not exists public.tool_usage_session (
  id uuid not null default gen_random_uuid(),
  tool_id uuid not null,
  site_id uuid not null,
  session_date date not null default CURRENT_DATE,
  operator_name text,
  status text not null default 'running'::text,
  started_by uuid not null,
  started_at timestamp with time zone not null default now(),
  ended_at timestamp with time zone,
  created_at timestamp with time zone not null default now()
);

-- 3. Keys and constraints
do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_pkey' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_pkey PRIMARY KEY (id);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_subcontractor_id_payment_number_key' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_subcontractor_id_payment_number_key UNIQUE (subcontractor_id, payment_number);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'tool_usage_event_pkey' and conrelid = 'public.tool_usage_event'::regclass) then
    alter table public.tool_usage_event add constraint tool_usage_event_pkey PRIMARY KEY (id);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'tool_usage_session_pkey' and conrelid = 'public.tool_usage_session'::regclass) then
    alter table public.tool_usage_session add constraint tool_usage_session_pkey PRIMARY KEY (id);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_actual_cost_id_fkey' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_actual_cost_id_fkey FOREIGN KEY (actual_cost_id) REFERENCES actual_cost(id) ON DELETE SET NULL;
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_certified_by_fkey' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_certified_by_fkey FOREIGN KEY (certified_by) REFERENCES auth.users(id);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_created_by_fkey' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_created_by_fkey FOREIGN KEY (created_by) REFERENCES auth.users(id);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_site_id_fkey' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_site_id_fkey FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE;
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_subcontractor_id_fkey' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_subcontractor_id_fkey FOREIGN KEY (subcontractor_id) REFERENCES subcontractor(id) ON DELETE CASCADE;
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'subcontractor_payment_work_order_id_fkey' and conrelid = 'public.subcontractor_payment'::regclass) then
    alter table public.subcontractor_payment add constraint subcontractor_payment_work_order_id_fkey FOREIGN KEY (work_order_id) REFERENCES subcontractor_work_order(id) ON DELETE SET NULL;
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'tool_usage_event_logged_by_fkey' and conrelid = 'public.tool_usage_event'::regclass) then
    alter table public.tool_usage_event add constraint tool_usage_event_logged_by_fkey FOREIGN KEY (logged_by) REFERENCES auth.users(id);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'tool_usage_event_session_id_fkey' and conrelid = 'public.tool_usage_event'::regclass) then
    alter table public.tool_usage_event add constraint tool_usage_event_session_id_fkey FOREIGN KEY (session_id) REFERENCES tool_usage_session(id) ON DELETE CASCADE;
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'tool_usage_session_site_id_fkey' and conrelid = 'public.tool_usage_session'::regclass) then
    alter table public.tool_usage_session add constraint tool_usage_session_site_id_fkey FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE;
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'tool_usage_session_started_by_fkey' and conrelid = 'public.tool_usage_session'::regclass) then
    alter table public.tool_usage_session add constraint tool_usage_session_started_by_fkey FOREIGN KEY (started_by) REFERENCES auth.users(id);
  end if;
end $c$;

do $c$ begin
  if not exists (select 1 from pg_constraint where conname = 'tool_usage_session_tool_id_fkey' and conrelid = 'public.tool_usage_session'::regclass) then
    alter table public.tool_usage_session add constraint tool_usage_session_tool_id_fkey FOREIGN KEY (tool_id) REFERENCES tool_inventory(id) ON DELETE CASCADE;
  end if;
end $c$;

-- 4. Indexes
CREATE UNIQUE INDEX IF NOT EXISTS tool_usage_session_one_open_idx ON public.tool_usage_session USING btree (tool_id) WHERE (status <> 'ended'::text);

-- 5. Row level security
alter table public.subcontractor_payment enable row level security;
alter table public.tool_usage_event enable row level security;
alter table public.tool_usage_session enable row level security;

-- 6. Functions (exact prod definitions)
CREATE OR REPLACE FUNCTION public.checkout_tool(p_tool_id uuid, p_worker_id uuid, p_meter_reading numeric DEFAULT NULL::numeric)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_site_id uuid;
  v_status text;
  v_category text;
  v_worker_site_id uuid;
  v_worker_name text;
  v_present_today boolean;
  v_log_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select site_id, status, category into v_site_id, v_status, v_category
  from public.tool_inventory
  where id = p_tool_id
  for update;

  if v_site_id is null then
    raise exception 'Tool not found';
  end if;

  if v_category = 'plant' then
    raise exception 'Heavy equipment no longer uses checkout - call start_usage_session instead';
  end if;

  if not (public.owns_site(v_site_id, v_user_id) or public.is_assigned_foreman(v_site_id, v_user_id)) then
    raise exception 'Not authorized for this site';
  end if;

  if v_status <> 'available' then
    raise exception 'Tool is not available (current status: %)', v_status;
  end if;

  select site_id, full_name into v_worker_site_id, v_worker_name
  from public.workers_master
  where id = p_worker_id;

  if v_worker_site_id is null or v_worker_site_id <> v_site_id then
    raise exception 'Worker not found on this site';
  end if;

  select exists (
    select 1 from public.attendance_log
    where site_id = v_site_id and worker_id = p_worker_id and date = current_date
  ) into v_present_today;

  if not v_present_today then
    raise exception '% must be marked present today before checking out a tool', v_worker_name;
  end if;

  insert into public.tool_checkout_log (tool_id, site_id, worker_id, checked_out_to, checked_out_by, meter_reading_out)
  values (p_tool_id, v_site_id, p_worker_id, v_worker_name, v_user_id, p_meter_reading)
  returning id into v_log_id;

  update public.tool_inventory
  set status = 'checked_out', current_holder_name = v_worker_name
  where id = p_tool_id;

  return v_log_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.enforce_work_order_approval_lock()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.owns_site(new.site_id, auth.uid()) then
    if new.description is distinct from old.description
      or new.value is distinct from old.value
      or new.subcontractor_id is distinct from old.subcontractor_id
      or new.site_id is distinct from old.site_id
    then
      raise exception 'Only the site owner can edit a work order''s details';
    end if;
    if not (old.status = 'open' and new.status = 'completed') then
      raise exception 'A foreman can only mark an open work order as completed - approval is the site owner''s call';
    end if;
  end if;
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.generate_subcontractor_payment(p_site_id uuid, p_subcontractor_id uuid, p_work_completed_value numeric, p_retention_percentage numeric DEFAULT NULL::numeric, p_work_order_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_retention_pct numeric;
  v_retention_amount numeric;
  v_previous_total numeric;
  v_net_due numeric;
  v_payment_number int;
  v_payment_id uuid;
  v_actual_cost_id uuid;
  v_month_total numeric;
  v_wht_flag boolean;
  v_work_order_status text;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  if not public.owns_site(p_site_id, v_user_id) then
    raise exception 'Only the site owner can generate a subcontractor payment';
  end if;

  if not public.subcontractor_is_compliant(p_subcontractor_id) then
    raise exception 'Subcontractor is missing NCA registration or has expired insurance';
  end if;

  if p_work_order_id is not null then
    select status into v_work_order_status
    from public.subcontractor_work_order
    where id = p_work_order_id;

    if v_work_order_status is distinct from 'approved' then
      raise exception 'Work order must be approved before it can be paid';
    end if;
  end if;

  v_retention_pct := coalesce(
    p_retention_percentage,
    (select retention_percentage from public.site_contract where site_id = p_site_id),
    0
  );

  select coalesce(sum(net_amount_due), 0) into v_previous_total
  from public.subcontractor_payment
  where subcontractor_id = p_subcontractor_id;

  v_retention_amount := p_work_completed_value * v_retention_pct / 100;
  v_net_due := p_work_completed_value - v_retention_amount - v_previous_total;

  select coalesce(sum(net_amount_due), 0) into v_month_total
  from public.subcontractor_payment
  where subcontractor_id = p_subcontractor_id
    and date_trunc('month', created_at) = date_trunc('month', now());

  v_wht_flag := (v_month_total + v_net_due) > 24000;

  select coalesce(max(payment_number), 0) + 1 into v_payment_number
  from public.subcontractor_payment
  where subcontractor_id = p_subcontractor_id;

  insert into public.actual_cost (
    site_id, subcontractor_id, cost_type, amount, invoice_reference, created_by
  ) values (
    p_site_id, p_subcontractor_id, 'subcontractor', v_net_due,
    'Subcontractor payment #' || v_payment_number, v_user_id
  )
  returning id into v_actual_cost_id;

  insert into public.subcontractor_payment (
    site_id, subcontractor_id, work_order_id, payment_number, work_completed_value,
    retention_percentage, retention_amount, previous_payments_total, net_amount_due,
    withholding_tax_flag, actual_cost_id, created_by
  ) values (
    p_site_id, p_subcontractor_id, p_work_order_id, v_payment_number, p_work_completed_value,
    v_retention_pct, v_retention_amount, v_previous_total, v_net_due,
    v_wht_flag, v_actual_cost_id, v_user_id
  )
  returning id into v_payment_id;

  return v_payment_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.pause_usage_session(p_session_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_site_id uuid;
  v_tool_id uuid;
  v_status text;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select site_id, tool_id, status into v_site_id, v_tool_id, v_status
  from public.tool_usage_session
  where id = p_session_id
  for update;

  if v_site_id is null then
    raise exception 'Usage session not found';
  end if;

  if not (public.owns_pro_site(v_site_id, v_user_id) or public.is_assigned_foreman_of_pro_site(v_site_id, v_user_id)) then
    raise exception 'Not authorized for this site';
  end if;

  if v_status <> 'running' then
    raise exception 'Session is not currently running (status: %)', v_status;
  end if;

  insert into public.tool_usage_event (session_id, event_type, logged_by)
  values (p_session_id, 'pause', v_user_id);

  update public.tool_usage_session set status = 'paused' where id = p_session_id;
  update public.tool_inventory set status = 'paused' where id = v_tool_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.resume_usage_session(p_session_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_site_id uuid;
  v_tool_id uuid;
  v_status text;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select site_id, tool_id, status into v_site_id, v_tool_id, v_status
  from public.tool_usage_session
  where id = p_session_id
  for update;

  if v_site_id is null then
    raise exception 'Usage session not found';
  end if;

  if not (public.owns_pro_site(v_site_id, v_user_id) or public.is_assigned_foreman_of_pro_site(v_site_id, v_user_id)) then
    raise exception 'Not authorized for this site';
  end if;

  if v_status <> 'paused' then
    raise exception 'Session is not currently paused (status: %)', v_status;
  end if;

  insert into public.tool_usage_event (session_id, event_type, logged_by)
  values (p_session_id, 'resume', v_user_id);

  update public.tool_usage_session set status = 'running' where id = p_session_id;
  update public.tool_inventory set status = 'running' where id = v_tool_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.return_tool(p_tool_id uuid, p_condition_on_return text DEFAULT NULL::text, p_meter_reading numeric DEFAULT NULL::numeric)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_site_id uuid;
  v_status text;
  v_category text;
  v_log_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select site_id, status, category into v_site_id, v_status, v_category
  from public.tool_inventory
  where id = p_tool_id
  for update;

  if v_site_id is null then
    raise exception 'Tool not found';
  end if;

  if v_category = 'plant' then
    raise exception 'Heavy equipment no longer uses checkout - call stop_usage_session instead';
  end if;

  if not (public.owns_site(v_site_id, v_user_id) or public.is_assigned_foreman(v_site_id, v_user_id)) then
    raise exception 'Not authorized for this site';
  end if;

  if v_status <> 'checked_out' then
    raise exception 'Tool is not currently checked out (current status: %)', v_status;
  end if;

  select id into v_log_id
  from public.tool_checkout_log
  where tool_id = p_tool_id and returned_at is null
  order by checked_out_at desc
  limit 1;

  if v_log_id is null then
    raise exception 'No open checkout record found for this tool';
  end if;

  update public.tool_checkout_log
  set returned_at = now(), condition_on_return = p_condition_on_return, meter_reading_in = p_meter_reading
  where id = v_log_id;

  update public.tool_inventory
  set status = 'available', current_holder_name = null
  where id = p_tool_id;

  return v_log_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.start_usage_session(p_tool_id uuid, p_operator_name text DEFAULT NULL::text, p_meter_reading numeric DEFAULT NULL::numeric)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_site_id uuid;
  v_category text;
  v_is_active boolean;
  v_session_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select site_id, category, is_active into v_site_id, v_category, v_is_active
  from public.tool_inventory
  where id = p_tool_id
  for update;

  if v_site_id is null then
    raise exception 'Equipment not found';
  end if;

  if v_category <> 'plant' then
    raise exception 'Not heavy equipment - use tool checkout instead';
  end if;

  if not (public.owns_pro_site(v_site_id, v_user_id) or public.is_assigned_foreman_of_pro_site(v_site_id, v_user_id)) then
    raise exception 'Not authorized for this site';
  end if;

  if not v_is_active then
    raise exception 'Equipment is not active on this site';
  end if;

  if exists (select 1 from public.tool_usage_session where tool_id = p_tool_id and status <> 'ended') then
    raise exception 'Equipment already has an open usage session';
  end if;

  insert into public.tool_usage_session (tool_id, site_id, operator_name, started_by, status)
  values (p_tool_id, v_site_id, nullif(trim(p_operator_name), ''), v_user_id, 'running')
  returning id into v_session_id;

  insert into public.tool_usage_event (session_id, event_type, meter_reading, logged_by)
  values (v_session_id, 'start', p_meter_reading, v_user_id);

  update public.tool_inventory set status = 'running' where id = p_tool_id;

  return v_session_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.stop_usage_session(p_session_id uuid, p_meter_reading numeric DEFAULT NULL::numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_site_id uuid;
  v_tool_id uuid;
  v_status text;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  select site_id, tool_id, status into v_site_id, v_tool_id, v_status
  from public.tool_usage_session
  where id = p_session_id
  for update;

  if v_site_id is null then
    raise exception 'Usage session not found';
  end if;

  if not (public.owns_pro_site(v_site_id, v_user_id) or public.is_assigned_foreman_of_pro_site(v_site_id, v_user_id)) then
    raise exception 'Not authorized for this site';
  end if;

  if v_status = 'ended' then
    raise exception 'Session has already ended';
  end if;

  insert into public.tool_usage_event (session_id, event_type, meter_reading, logged_by)
  values (p_session_id, 'stop', p_meter_reading, v_user_id);

  update public.tool_usage_session set status = 'ended', ended_at = now() where id = p_session_id;
  update public.tool_inventory set status = 'idle' where id = v_tool_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.subcontractor_is_compliant(p_subcontractor_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select
    coalesce(nca_number, '') <> ''
    and (insurance_expiry is null or insurance_expiry >= current_date)
  from public.subcontractor
  where id = p_subcontractor_id;
$function$
;

-- 7. Policies: reset the affected tables to prod's set
do $p$
declare r record;
begin
  for r in select policyname, tablename from pg_policies
           where schemaname = 'public' and tablename in ('subcontractor', 'subcontractor_work_order', 'subcontractor_payment', 'tool_inventory', 'tool_usage_session', 'tool_usage_event', 'variation_order')
  loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $p$;

create policy "Admin roles can manage all subcontractors" on public.subcontractor as permissive for all to authenticated
  using ((has_role(( SELECT auth.uid() AS uid), 'admin'::app_role) OR has_role(( SELECT auth.uid() AS uid), 'super_admin'::app_role)));

create policy "Only site owner can manage subcontractors" on public.subcontractor as permissive for all to authenticated
  using (owns_site(site_id, ( SELECT auth.uid() AS uid)))
  with check (owns_site(site_id, ( SELECT auth.uid() AS uid)));

create policy "Site owner or assigned foreman can view subcontractors" on public.subcontractor as permissive for select to authenticated
  using ((owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid))));

create policy "Admin roles can manage all subcontractor payments" on public.subcontractor_payment as permissive for all to authenticated
  using ((has_role(( SELECT auth.uid() AS uid), 'admin'::app_role) OR has_role(( SELECT auth.uid() AS uid), 'super_admin'::app_role)));

create policy "Only site owner can manage subcontractor payments" on public.subcontractor_payment as permissive for all to authenticated
  using (owns_site(site_id, ( SELECT auth.uid() AS uid)))
  with check (owns_site(site_id, ( SELECT auth.uid() AS uid)));

create policy "Site owner or assigned foreman can view subcontractor payments" on public.subcontractor_payment as permissive for select to authenticated
  using ((owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid))));

create policy "Admin roles can manage all work orders" on public.subcontractor_work_order as permissive for all to authenticated
  using ((has_role(( SELECT auth.uid() AS uid), 'admin'::app_role) OR has_role(( SELECT auth.uid() AS uid), 'super_admin'::app_role)));

create policy "Site owner can create work orders" on public.subcontractor_work_order as permissive for insert to authenticated
  with check (owns_site(site_id, ( SELECT auth.uid() AS uid)));

create policy "Site owner can delete work orders" on public.subcontractor_work_order as permissive for delete to authenticated
  using (owns_site(site_id, ( SELECT auth.uid() AS uid)));

create policy "Site owner or assigned foreman can update work orders" on public.subcontractor_work_order as permissive for update to authenticated
  using ((owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid))))
  with check ((owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid))));

create policy "Site owner or assigned foreman can view work orders" on public.subcontractor_work_order as permissive for select to authenticated
  using ((owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid))));

create policy "Admin roles can manage all tools" on public.tool_inventory as permissive for all to authenticated
  using ((has_role(( SELECT auth.uid() AS uid), 'admin'::app_role) OR has_role(( SELECT auth.uid() AS uid), 'super_admin'::app_role)));

create policy "Hand tools: owner or foreman manage" on public.tool_inventory as permissive for all to authenticated
  using (((category IS DISTINCT FROM 'plant'::text) AND (owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid)))))
  with check (((category IS DISTINCT FROM 'plant'::text) AND (owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid)))));

create policy "Plant: owner manages" on public.tool_inventory as permissive for all to authenticated
  using (((category = 'plant'::text) AND owns_pro_site(site_id, ( SELECT auth.uid() AS uid))))
  with check (((category = 'plant'::text) AND owns_pro_site(site_id, ( SELECT auth.uid() AS uid))));

create policy "Admin roles can manage all usage events" on public.tool_usage_event as permissive for all to authenticated
  using ((has_role(( SELECT auth.uid() AS uid), 'admin'::app_role) OR has_role(( SELECT auth.uid() AS uid), 'super_admin'::app_role)));

create policy "Plant site owner or foreman can view usage events" on public.tool_usage_event as permissive for select to authenticated
  using ((EXISTS ( SELECT 1
   FROM tool_usage_session s
  WHERE ((s.id = tool_usage_event.session_id) AND (owns_pro_site(s.site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman_of_pro_site(s.site_id, ( SELECT auth.uid() AS uid)))))));

create policy "Admin roles can manage all usage sessions" on public.tool_usage_session as permissive for all to authenticated
  using ((has_role(( SELECT auth.uid() AS uid), 'admin'::app_role) OR has_role(( SELECT auth.uid() AS uid), 'super_admin'::app_role)));

create policy "Plant site owner or foreman can view usage sessions" on public.tool_usage_session as permissive for select to authenticated
  using ((owns_pro_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman_of_pro_site(site_id, ( SELECT auth.uid() AS uid))));

create policy "Admin roles can manage all variation orders" on public.variation_order as permissive for all to authenticated
  using ((has_role(( SELECT auth.uid() AS uid), 'admin'::app_role) OR has_role(( SELECT auth.uid() AS uid), 'super_admin'::app_role)));

create policy "Only site owner can decide variation orders" on public.variation_order as permissive for update to authenticated
  using (owns_site(site_id, ( SELECT auth.uid() AS uid)))
  with check (owns_site(site_id, ( SELECT auth.uid() AS uid)));

create policy "Site owner or assigned foreman can raise variation orders" on public.variation_order as permissive for insert to authenticated
  with check (((raised_by = ( SELECT auth.uid() AS uid)) AND (status = 'open'::text) AND (owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid)))));

create policy "Site owner or assigned foreman can view variation orders" on public.variation_order as permissive for select to authenticated
  using ((owns_site(site_id, ( SELECT auth.uid() AS uid)) OR is_assigned_foreman(site_id, ( SELECT auth.uid() AS uid))));

-- 8. Triggers
drop trigger if exists on_work_order_update_enforce_approval_lock on public.subcontractor_work_order;
CREATE TRIGGER on_work_order_update_enforce_approval_lock BEFORE UPDATE ON public.subcontractor_work_order FOR EACH ROW EXECUTE FUNCTION enforce_work_order_approval_lock();

-- 9. Foreman view of tool_inventory without cost_per_hour (read by
-- useTools.tsx). Prod's definition, owner and grants as they are: owned by
-- postgres, not security_invoker, row filter in the WHERE clause. Its write
-- grants are tightened in the next migration.
create or replace view public.tool_inventory_foreman as
 SELECT id,
    site_id,
    tool_name,
    tool_id_number,
    category,
    status,
    current_holder_name,
    condition_notes,
    meter_unit,
    is_active,
    created_at
   FROM tool_inventory
  WHERE category IS DISTINCT FROM 'plant'::text AND is_assigned_foreman(site_id, auth.uid()) OR category = 'plant'::text AND is_assigned_foreman_of_pro_site(site_id, auth.uid());
