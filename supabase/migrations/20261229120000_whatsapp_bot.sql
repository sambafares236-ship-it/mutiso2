-- WhatsApp assistant moved from n8n into Supabase (2026-12-29).
--
-- n8n on Railway and the mutiso-test5 Evolution instance both went down,
-- so the chatbot stopped answering. Its replacement:
--
--   Evolution (office PC) -> whatsapp-sender (same Docker network, nothing public)
--     -> edge function whatsapp-bot (header x-sender-secret)
--     -> reply text back to the sender, which sends it on WhatsApp.
--
-- This migration holds the data side: who is messaging (bot_resolve_contractor)
-- and the conversation log the assistant uses as memory (bot_message).
--
-- Memory is stored as plain user/assistant text only. Tool calls and results are
-- never stored, so a history window can never start in the middle of a
-- function-call/function-response pair (the bug that broke the n8n bot's chat
-- memory, see CLAUDE.md).

create table public.bot_message (
  id uuid primary key default gen_random_uuid(),
  contractor_id uuid not null references auth.users(id) on delete cascade,
  -- WhatsApp's own id for an inbound message. Unique, so a webhook Evolution
  -- delivers twice is answered once. Null for the assistant's replies.
  wa_message_id text unique check (wa_message_id is null or length(wa_message_id) between 1 and 200),
  role text not null check (role in ('user', 'assistant')),
  content text not null check (length(content) between 1 and 4000),
  created_at timestamptz not null default now(),
  check ((role = 'user') = (wa_message_id is not null))
);

create index bot_message_contractor_created_idx on public.bot_message (contractor_id, created_at desc);

alter table public.bot_message enable row level security;
-- No policies: only the service role (the edge function) reads or writes it.
revoke all on table public.bot_message from public, anon, authenticated;

comment on table public.bot_message is
  'WhatsApp assistant conversation log (user/assistant text only). Service role only. Kept 30 days.';

-- Who is messaging. A phone number identifies at most one profile
-- (profiles_normalized_phone_unique), so this cannot pick an arbitrary row the
-- way the n8n query''s "limit 1" could. Only contractors/admins are answered:
-- WhatsApp is for contractors, never foremen (owner decision 2026-12-29).
-- Sites are the ones the contractor can use right now (active and not lapsed),
-- each with whether the assistant is included for it.
create or replace function public.bot_resolve_contractor(p_phone text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'contractor_id', p.id,
    'full_name', p.full_name,
    'sites', coalesce((
      select jsonb_agg(jsonb_build_object(
               'site_id', s.id,
               'site_name', s.site_name,
               'bot_active', public.site_whatsapp_bot_active(s.id))
             order by s.site_name)
      from public.sites s
      where s.owner_id = p.id
        and s.status = 'active'
        and s.subscription_end >= current_date
    ), '[]'::jsonb)
  )
  from public.profiles p
  where public.normalize_ke_phone(p.phone_number) = public.normalize_ke_phone(p_phone)
    and public.normalize_ke_phone(p_phone) is not null
    and exists (
      select 1 from public.user_roles r
      where r.user_id = p.id and r.role in ('contractor', 'admin', 'super_admin')
    )
$$;

revoke all on function public.bot_resolve_contractor(text) from public, anon, authenticated;
grant execute on function public.bot_resolve_contractor(text) to service_role;

-- 30-day retention for the conversation log.
select cron.schedule(
  'bot-message-cleanup',
  '23 3 * * *',
  $$delete from public.bot_message where created_at < now() - interval '30 days'$$
);
