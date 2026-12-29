-- WhatsApp messages go to contractors only, never to foremen, and only
-- after the contractor opts in from Settings.
--
-- * message_outbox: within a tenant (owner_id set), a WhatsApp message must
--   be addressed to the owner. A table constraint, so even a direct
--   service-role insert can't address a foreman. Messages to the platform
--   admin (owner_id null) are unaffected. enqueue_message() returns
--   'not_contractor' instead of raising, like its other refusals.
-- * set_whatsapp_opt_in(): the only way a user changes their opt-in. It
--   stamps the time on the server (a client can't backdate consent), refuses
--   accounts that aren't a contractor or admin, and needs a valid saved
--   phone number to opt in.
-- * A trigger stops signed-in users writing the two columns directly through
--   the profiles UPDATE policy. Inside set_whatsapp_opt_in() (security
--   definer) current_user is the function owner, so the trigger lets it through.

alter table public.message_outbox
  add constraint message_outbox_whatsapp_contractor_only
  check (channel <> 'whatsapp' or owner_id is null or recipient_id = owner_id);

-- enqueue_message(): unchanged except the contractor-only check.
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
    -- Within a tenant, WhatsApp goes to the contractor only. Foremen don't
    -- get WhatsApp (also a table constraint, message_outbox_whatsapp_contractor_only).
    if p_owner_id is not null and p_recipient_id <> p_owner_id then
      return query select null::uuid, 'not_contractor'::text;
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

revoke execute on function public.enqueue_message(text, text, text, text, uuid, uuid, uuid, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.enqueue_message(text, text, text, text, uuid, uuid, uuid, text, text, text, timestamptz) to service_role;

create or replace function public.guard_whatsapp_opt_in_columns()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') and (
    (tg_op = 'INSERT' and (new.whatsapp_opted_in_at is not null or new.whatsapp_opted_out_at is not null))
    or (tg_op = 'UPDATE' and (new.whatsapp_opted_in_at is distinct from old.whatsapp_opted_in_at
                              or new.whatsapp_opted_out_at is distinct from old.whatsapp_opted_out_at))
  ) then
    raise exception 'Change WhatsApp messages from Settings (set_whatsapp_opt_in)';
  end if;
  return new;
end;
$$;

create trigger guard_whatsapp_opt_in_columns
  before insert or update on public.profiles
  for each row execute function public.guard_whatsapp_opt_in_columns();

create or replace function public.set_whatsapp_opt_in(p_opt_in boolean)
returns table (whatsapp_opted_in_at timestamptz, whatsapp_opted_out_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Not signed in';
  end if;
  if not (public.has_role(v_uid, 'contractor') or public.has_role(v_uid, 'admin') or public.has_role(v_uid, 'super_admin')) then
    raise exception 'WhatsApp messages are for contractors only';
  end if;
  if p_opt_in and public.normalize_ke_phone((select p.phone_number from public.profiles p where p.id = v_uid)) is null then
    raise exception 'Save a valid WhatsApp number first';
  end if;

  if p_opt_in then
    update public.profiles p set whatsapp_opted_in_at = now() where p.id = v_uid;
  else
    update public.profiles p set whatsapp_opted_out_at = now() where p.id = v_uid;
  end if;

  return query select p.whatsapp_opted_in_at, p.whatsapp_opted_out_at from public.profiles p where p.id = v_uid;
end;
$$;

revoke execute on function public.set_whatsapp_opt_in(boolean) from public, anon;
grant execute on function public.set_whatsapp_opt_in(boolean) to authenticated, service_role;
