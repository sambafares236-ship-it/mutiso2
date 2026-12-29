-- Part 2 of the n8n handover: a message queue (outbox) that Supabase owns.
--
-- Nothing is connected to it yet. n8n still sends every real alert, so
-- queueing those here as well would send duplicates. Later work moves each
-- alert across and switches off its n8n workflow at the same time.
--
-- How it works:
--   * Something queues a message with enqueue_message(). The recipient's
--     phone/email is fixed at that moment; the sender never looks it up again.
--   * A sender claims a small batch for one channel with claim_messages()
--     (FOR UPDATE SKIP LOCKED plus a short lock, so two senders never get the
--     same message), sends, and reports with report_message_result().
--     Failures retry after 1, 5, 30 and 60 minutes and stop as 'failed' after
--     the fifth attempt. A message past expires_at is never handed out.
--   * Email is sent by the send-messages edge function (Resend), triggered by
--     cron. WhatsApp is sent by the local sender on the owner's PC (Part 3),
--     which talks only to send-messages with its own secret and never holds
--     the service key.
--   * automation_health_check() (called by the automation-health function
--     every 5 minutes) queues one alert email per problem: the local sender
--     quiet for 10 minutes, WhatsApp disconnected, or a message failed. The
--     dedupe key is what makes it one email per problem rather than per run.
--
-- Everything here is service_role only: RLS on with no client policies, table
-- privileges revoked from anon/authenticated, and EXECUTE on every function
-- revoked from public/anon/authenticated (Supabase grants new functions to
-- anon/authenticated explicitly, so revoking from public alone isn't enough).

-- 1. Opt-in to WhatsApp ----------------------------------------------------

alter table public.profiles
  add column if not exists whatsapp_opted_in_at timestamptz,
  add column if not exists whatsapp_opted_out_at timestamptz;

comment on column public.profiles.whatsapp_opted_in_at is
  'When this person agreed to receive WhatsApp messages from JengaOps. WhatsApp to a contractor or foreman needs this set and no later opt-out (see whatsapp_opted_in()).';
comment on column public.profiles.whatsapp_opted_out_at is
  'When this person last asked to stop WhatsApp messages. An opt-out later than the opt-in wins.';

create or replace function public.whatsapp_opted_in(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select p.whatsapp_opted_in_at is not null
       and (p.whatsapp_opted_out_at is null or p.whatsapp_opted_out_at < p.whatsapp_opted_in_at)
    from public.profiles p
    where p.id = p_user_id
  ), false)
$$;

-- 2. Tables ------------------------------------------------------------------

-- Lets message_outbox say "this site belongs to this owner" as a foreign key
-- instead of a trigger. id is already unique, so this can never fail.
alter table public.sites
  add constraint sites_id_owner_id_key unique (id, owner_id);

create table public.message_outbox (
  id uuid primary key default gen_random_uuid(),
  -- The contractor (tenant). Null only for messages to the platform admin.
  owner_id uuid references auth.users(id) on delete cascade,
  site_id uuid,
  recipient_id uuid references auth.users(id) on delete cascade,
  recipient_phone text,
  recipient_email text,
  channel text not null check (channel in ('whatsapp', 'email')),
  kind text not null check (kind ~ '^[a-z0-9_]{1,60}$'),
  subject text,
  body text not null check (length(body) between 1 and 4000),
  dedupe_key text not null unique check (length(dedupe_key) between 1 and 300),
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'failed', 'expired')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until timestamptz,
  expires_at timestamptz not null default (now() + interval '24 hours'),
  provider_message_id text,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  -- The site must belong to owner_id. MATCH SIMPLE skips the check when
  -- owner_id is null, hence the second constraint.
  constraint message_outbox_site_belongs_to_owner
    foreign key (site_id, owner_id) references public.sites (id, owner_id)
    on delete cascade on update cascade,
  constraint message_outbox_site_needs_owner check (site_id is null or owner_id is not null),
  constraint message_outbox_recipient_address check (
    (channel = 'whatsapp' and recipient_phone ~ '^254[17][0-9]{8}$')
    or (channel = 'email' and recipient_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')
  )
);

comment on table public.message_outbox is
  'Outgoing WhatsApp/email queue. Written and read only through enqueue_message(), claim_messages() and report_message_result() (service_role). See 20261229110000_message_outbox.sql.';

create index message_outbox_claim_idx
  on public.message_outbox (channel, next_attempt_at)
  where status in ('pending', 'sending');
create index message_outbox_owner_idx on public.message_outbox (owner_id);
create index message_outbox_site_idx on public.message_outbox (site_id);
create index message_outbox_recipient_idx on public.message_outbox (recipient_id);

create table public.automation_heartbeat (
  component text primary key check (length(component) between 1 and 60),
  status text not null default 'ok',
  status_since timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  details jsonb not null default '{}'::jsonb
);

comment on table public.automation_heartbeat is
  'Last check-in per automation component (whatsapp-sender, email-sender, automation-health). status_since changes only when status changes, so it identifies one outage.';

alter table public.message_outbox enable row level security;
alter table public.automation_heartbeat enable row level security;
revoke all on public.message_outbox from anon, authenticated;
revoke all on public.automation_heartbeat from anon, authenticated;

-- 3. Queue a message ---------------------------------------------------------
--
-- Returns the message id and what happened:
--   queued        new message
--   duplicate     dedupe_key already used; nothing changed (id is the existing one)
--   no_recipient  no usable phone/email for this channel
--   no_opt_in     WhatsApp to a contractor/foreman who hasn't opted in (or opted out)
-- It never raises for these, so a future trigger that queues an alert can't
-- abort the business transaction it's attached to. A site that doesn't
-- belong to the owner is a programming error and does raise.
create or replace function public.enqueue_message(
  p_channel text,
  p_kind text,
  p_body text,
  p_dedupe_key text,
  p_owner_id uuid default null,
  p_site_id uuid default null,
  p_recipient_id uuid default null,
  p_recipient_phone text default null,
  p_recipient_email text default null,
  p_subject text default null,
  p_expires_at timestamptz default null
)
returns table (message_id uuid, result text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_phone text;
  v_email text;
  v_id uuid;
begin
  if p_channel not in ('whatsapp', 'email') then
    raise exception 'Unknown channel %', p_channel;
  end if;

  if p_site_id is not null and not exists (
    select 1 from public.sites s where s.id = p_site_id and s.owner_id = p_owner_id
  ) then
    raise exception 'Site % does not belong to owner %', p_site_id, p_owner_id;
  end if;

  select m.id into v_id from public.message_outbox m where m.dedupe_key = p_dedupe_key;
  if v_id is not null then
    return query select v_id, 'duplicate'::text;
    return;
  end if;

  -- Fix the address now; the sender never looks it up again.
  if p_channel = 'whatsapp' then
    -- Messages within a tenant must name a person, so their opt-in can be
    -- checked. Messages to the platform admin (owner_id null) needn't.
    if p_owner_id is not null and p_recipient_id is null then
      return query select null::uuid, 'no_recipient'::text;
      return;
    end if;
    if p_recipient_id is not null and not public.whatsapp_opted_in(p_recipient_id) then
      return query select null::uuid, 'no_opt_in'::text;
      return;
    end if;
    v_phone := public.normalize_ke_phone(coalesce(
      p_recipient_phone,
      (select p.phone_number from public.profiles p where p.id = p_recipient_id)
    ));
    if v_phone is null then
      return query select null::uuid, 'no_recipient'::text;
      return;
    end if;
  else
    v_email := lower(btrim(coalesce(
      p_recipient_email,
      (select p.email_address from public.profiles p where p.id = p_recipient_id)
    )));
    if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      return query select null::uuid, 'no_recipient'::text;
      return;
    end if;
  end if;

  insert into public.message_outbox (
    owner_id, site_id, recipient_id, recipient_phone, recipient_email,
    channel, kind, subject, body, dedupe_key, expires_at
  ) values (
    p_owner_id, p_site_id, p_recipient_id, v_phone, v_email,
    p_channel, p_kind, p_subject, p_body, p_dedupe_key,
    coalesce(p_expires_at, now() + interval '24 hours')
  )
  on conflict (dedupe_key) do nothing
  returning id into v_id;

  if v_id is null then
    -- Lost a race with an identical enqueue.
    select m.id into v_id from public.message_outbox m where m.dedupe_key = p_dedupe_key;
    return query select v_id, 'duplicate'::text;
    return;
  end if;

  return query select v_id, 'queued'::text;
end;
$$;

-- 4. Claim messages ------------------------------------------------------------
--
-- Hands out up to p_limit due messages for one channel and locks them for
-- p_lock_seconds. A message whose lock has run out (its sender died) can be
-- claimed again; the local sender keeps a record of what it already sent so
-- it reports instead of re-sending. Each claim counts as an attempt.
create or replace function public.claim_messages(
  p_channel text,
  p_limit integer default 5,
  p_lock_seconds integer default 60
)
returns table (
  id uuid,
  channel text,
  kind text,
  recipient_phone text,
  recipient_email text,
  subject text,
  body text,
  attempts integer,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_limit integer := least(greatest(coalesce(p_limit, 5), 1), 50);
  v_lock interval := make_interval(secs => least(greatest(coalesce(p_lock_seconds, 60), 10), 600));
begin
  -- Never send a message past its expiry.
  update public.message_outbox m
  set status = 'expired', locked_until = null
  where m.channel = p_channel
    and m.status in ('pending', 'sending')
    and m.expires_at <= now()
    and (m.locked_until is null or m.locked_until <= now());

  -- Opt-in is checked again at send time: someone may have opted out since.
  if p_channel = 'whatsapp' then
    update public.message_outbox m
    set status = 'failed', locked_until = null,
        last_error = 'opt_out: recipient has not opted in to WhatsApp, or has opted out'
    where m.channel = 'whatsapp'
      and m.status = 'pending'
      and m.recipient_id is not null
      and not public.whatsapp_opted_in(m.recipient_id);
  end if;

  return query
  with due as (
    select m.id
    from public.message_outbox m
    where m.channel = p_channel
      and m.status in ('pending', 'sending')
      and m.next_attempt_at <= now()
      and m.expires_at > now()
      and (m.locked_until is null or m.locked_until <= now())
    order by m.next_attempt_at, m.created_at
    limit v_limit
    for update skip locked
  )
  update public.message_outbox m
  set status = 'sending',
      locked_until = now() + v_lock,
      attempts = m.attempts + 1
  from due
  where m.id = due.id
  returning m.id, m.channel, m.kind, m.recipient_phone, m.recipient_email,
            m.subject, m.body, m.attempts, m.expires_at;
end;
$$;

-- 5. Report a result -------------------------------------------------------------
--
-- Returns: sent, already_sent, retry_scheduled, failed, stale, not_found.
-- A success is accepted whatever the current status (a late report after the
-- lock ran out still means it went out), so reporting twice is harmless.
create or replace function public.report_message_result(
  p_message_id uuid,
  p_success boolean,
  p_provider_message_id text default null,
  p_error text default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_attempts integer;
  -- Wait after attempt 1, 2, 3, 4. The fifth failure is final.
  v_delays_minutes constant integer[] := array[1, 5, 30, 60];
begin
  select m.status, m.attempts into v_status, v_attempts
  from public.message_outbox m
  where m.id = p_message_id
  for update;

  if v_status is null then
    return 'not_found';
  end if;

  if p_success then
    if v_status = 'sent' then
      return 'already_sent';
    end if;
    update public.message_outbox
    set status = 'sent', sent_at = now(), locked_until = null,
        provider_message_id = left(p_provider_message_id, 200), last_error = null
    where id = p_message_id;
    return 'sent';
  end if;

  if v_status <> 'sending' then
    return 'stale';
  end if;

  if v_attempts >= 5 then
    update public.message_outbox
    set status = 'failed', locked_until = null, last_error = left(p_error, 1000)
    where id = p_message_id;
    return 'failed';
  end if;

  update public.message_outbox
  set status = 'pending', locked_until = null, last_error = left(p_error, 1000),
      next_attempt_at = now() + make_interval(mins => v_delays_minutes[greatest(v_attempts, 1)])
  where id = p_message_id;
  return 'retry_scheduled';
end;
$$;

-- 6. Heartbeat ------------------------------------------------------------------

create or replace function public.record_heartbeat(
  p_component text,
  p_status text default 'ok',
  p_details jsonb default '{}'::jsonb
)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.automation_heartbeat as h (component, status, status_since, last_seen_at, details)
  values (p_component, coalesce(p_status, 'ok'), now(), now(), coalesce(p_details, '{}'::jsonb))
  on conflict (component) do update
  set status = excluded.status,
      status_since = case when h.status is distinct from excluded.status then now() else h.status_since end,
      last_seen_at = now(),
      details = excluded.details;
$$;

-- 7. Health check -----------------------------------------------------------------
--
-- Finds problems and queues one alert email per problem to p_alert_email.
-- Each problem has a stable key, used as the dedupe key, so running every
-- 5 minutes doesn't repeat an alert:
--   sender-quiet:<last heartbeat>       local sender silent for p_quiet_minutes
--   whatsapp-down:<status>:<since>      sender alive but WhatsApp not 'open'
--   message-failed:<id>                 a message gave up (opt-outs excluded)
-- The sender is only checked once it has checked in at least once, so this
-- stays quiet before Part 3 is set up.
create or replace function public.automation_health_check(
  p_alert_email text default null,
  p_email_configured boolean default false,
  p_quiet_minutes integer default 10
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sender public.automation_heartbeat;
  v_problems jsonb := '[]'::jsonb;
  v_problem jsonb;
  v_queued integer := 0;
  v_result text;
  r record;
begin
  perform public.record_heartbeat('automation-health', 'ok',
    jsonb_build_object('email_configured', p_email_configured, 'alert_email_set', p_alert_email is not null));

  select * into v_sender from public.automation_heartbeat where component = 'whatsapp-sender';

  if v_sender.component is not null then
    if v_sender.last_seen_at < now() - make_interval(mins => p_quiet_minutes) then
      v_problems := v_problems || jsonb_build_object(
        'key', 'sender-quiet:' || to_char(v_sender.last_seen_at at time zone 'UTC', 'YYYYMMDD"T"HH24MISS'),
        'subject', 'JengaOps: the WhatsApp sender has stopped checking in',
        'body', format('The WhatsApp sender on the office PC last checked in at %s (Nairobi time). Queued WhatsApp messages will wait until it is back. Check the PC is on, logged in and Docker is running.',
                       to_char(v_sender.last_seen_at at time zone 'Africa/Nairobi', 'DD Mon YYYY HH24:MI')));
    elsif v_sender.status <> 'open' then
      v_problems := v_problems || jsonb_build_object(
        'key', 'whatsapp-down:' || v_sender.status || ':' || to_char(v_sender.status_since at time zone 'UTC', 'YYYYMMDD"T"HH24MISS'),
        'subject', 'JengaOps: WhatsApp is disconnected',
        'body', format('The WhatsApp sender is running, but its WhatsApp connection has been "%s" since %s (Nairobi time). Messages will wait. If it does not reconnect, the phone may need to scan a new QR code.',
                       v_sender.status, to_char(v_sender.status_since at time zone 'Africa/Nairobi', 'DD Mon YYYY HH24:MI')));
    end if;
  end if;

  for r in
    select m.id, m.channel, m.kind, m.attempts, m.last_error
    from public.message_outbox m
    where m.status = 'failed'
      and coalesce(m.last_error, '') not like 'opt_out:%'
      and m.created_at > now() - interval '7 days'
    order by m.created_at
    limit 20
  loop
    v_problems := v_problems || jsonb_build_object(
      'key', 'message-failed:' || r.id,
      'subject', format('JengaOps: a %s message failed', r.channel),
      'body', format('Message %s (%s, %s) gave up after %s attempts. Last error: %s',
                     r.id, r.kind, r.channel, r.attempts, coalesce(r.last_error, 'none')));
  end loop;

  if p_alert_email is not null then
    for v_problem in select * from jsonb_array_elements(v_problems) loop
      select e.result into v_result
      from public.enqueue_message(
        p_channel := 'email',
        p_kind := 'automation_alert',
        p_body := v_problem->>'body',
        p_dedupe_key := 'health:' || (v_problem->>'key'),
        p_recipient_email := p_alert_email,
        p_subject := v_problem->>'subject'
      ) e;
      if v_result = 'queued' then
        v_queued := v_queued + 1;
      end if;
    end loop;
  end if;

  return jsonb_build_object(
    'checked_at', now(),
    'email_configured', p_email_configured,
    'alert_email_set', p_alert_email is not null,
    'problems', (select coalesce(jsonb_agg(p->>'key'), '[]'::jsonb) from jsonb_array_elements(v_problems) p),
    'alerts_queued', v_queued,
    'queue', (
      select coalesce(jsonb_object_agg(k, n), '{}'::jsonb)
      from (select channel || ':' || status as k, count(*) as n
            from public.message_outbox
            where status in ('pending', 'sending') or created_at > now() - interval '1 day'
            group by 1) q
    ),
    'whatsapp_sender', case when v_sender.component is null then null else jsonb_build_object(
      'status', v_sender.status, 'last_seen_at', v_sender.last_seen_at, 'details', v_sender.details) end
  );
end;
$$;

-- 8. Cron -------------------------------------------------------------------------
--
-- pg_cron calls the two edge functions through pg_net. The functions' base
-- URL and the cron secret come from Vault, so the same migration works on
-- dev and prod and does nothing until both secrets are created:
--   select vault.create_secret('https://<ref>.supabase.co/functions/v1', 'automation_functions_url');
--   select vault.create_secret('<random>', 'automation_cron_secret');
-- (the same cron secret goes in the functions' AUTOMATION_CRON_SECRET).
-- Cron runs in UTC; Nairobi is UTC+3. These jobs run every few minutes, so
-- that only matters for anything scheduled at a time of day later.

create extension if not exists pg_cron;

create or replace function public.invoke_automation_function(p_function text, p_body jsonb default '{}'::jsonb)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url text;
  v_secret text;
begin
  if p_function not in ('send-messages', 'automation-health') then
    raise exception 'Unknown automation function %', p_function;
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'automation_functions_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'automation_cron_secret';
  if v_url is null or v_secret is null then
    return null;
  end if;
  return net.http_post(
    url := rtrim(v_url, '/') || '/' || p_function,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret),
    body := coalesce(p_body, '{}'::jsonb),
    timeout_milliseconds := 30000
  );
end;
$$;

select cron.schedule('outbox-send-email', '* * * * *',
  $cron$select public.invoke_automation_function('send-messages', '{"action":"send-email"}'::jsonb)$cron$);
select cron.schedule('automation-health', '*/5 * * * *',
  $cron$select public.invoke_automation_function('automation-health')$cron$);
-- The two jobs above log ~1,700 runs a day into cron.job_run_details; keep a week.
select cron.schedule('cron-history-cleanup', '17 3 * * *',
  $cron$delete from cron.job_run_details where end_time < now() - interval '7 days'$cron$);

-- 9. Lock the functions down ------------------------------------------------------

revoke execute on function public.whatsapp_opted_in(uuid) from public, anon, authenticated;
revoke execute on function public.enqueue_message(text, text, text, text, uuid, uuid, uuid, text, text, text, timestamptz) from public, anon, authenticated;
revoke execute on function public.claim_messages(text, integer, integer) from public, anon, authenticated;
revoke execute on function public.report_message_result(uuid, boolean, text, text) from public, anon, authenticated;
revoke execute on function public.record_heartbeat(text, text, jsonb) from public, anon, authenticated;
revoke execute on function public.automation_health_check(text, boolean, integer) from public, anon, authenticated;
revoke execute on function public.invoke_automation_function(text, jsonb) from public, anon, authenticated;

grant execute on function public.whatsapp_opted_in(uuid) to service_role;
grant execute on function public.enqueue_message(text, text, text, text, uuid, uuid, uuid, text, text, text, timestamptz) to service_role;
grant execute on function public.claim_messages(text, integer, integer) to service_role;
grant execute on function public.report_message_result(uuid, boolean, text, text) to service_role;
grant execute on function public.record_heartbeat(text, text, jsonb) to service_role;
grant execute on function public.automation_health_check(text, boolean, integer) to service_role;
grant execute on function public.invoke_automation_function(text, jsonb) to service_role;
