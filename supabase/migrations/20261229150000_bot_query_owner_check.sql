-- WhatsApp assistant: the database itself keeps each contractor to their own sites
-- (owner request 2026-12-29: "the bot is private to every contractor").
--
-- The assistant already resolves the sender to one contractor (phone numbers
-- are unique), shows the model only that contractor's sites, and the
-- whatsapp-bot function refuses any other site_id. bot_query_site_data() checks
-- that a site includes the assistant, but not whose site it is, so the
-- function's own check was the only thing keeping contractors apart. This adds
-- the same rule in the database: the assistant calls bot_query_contractor_site()
-- with the contractor it resolved, and it refuses a site that contractor
-- doesn't own.

create or replace function public.bot_query_contractor_site(
  p_contractor_id uuid,
  p_query_type text,
  p_site_id uuid,
  p_date_range_days int default 30
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if p_contractor_id is null or not exists (
    select 1 from public.sites s where s.id = p_site_id and s.owner_id = p_contractor_id
  ) then
    return jsonb_build_object('data', jsonb_build_object(
      'error', 'not_your_site',
      'message', 'This site does not belong to this contractor. No data can be shared.'
    ));
  end if;
  return public.bot_query_site_data(p_query_type, p_site_id, p_date_range_days);
end;
$$;

revoke all on function public.bot_query_contractor_site(uuid, text, uuid, int) from public, anon, authenticated;
grant execute on function public.bot_query_contractor_site(uuid, text, uuid, int) to service_role;
