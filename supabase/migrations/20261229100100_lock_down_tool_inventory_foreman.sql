-- tool_inventory_foreman (captured in 20261229100000) is owned by postgres,
-- which bypasses RLS, and is not security_invoker, so its own WHERE clause
-- is the only row filter. As a simple one-table view it is also
-- auto-updatable, and Supabase's default grants gave anon and authenticated
-- INSERT/UPDATE/DELETE on it. Result, verified on dev: anyone with the
-- public anon key could insert tool_inventory rows into any site through
-- the view, though a direct insert is refused by RLS. A foreman could also
-- update or delete plant rows, which tool_inventory's policies reserve for
-- the owner.
--
-- The app only reads this view (useTools.tsx), so: reads for signed-in
-- users only, no writes for anyone but service_role, and security_barrier
-- so caller-supplied filters can't be evaluated ahead of the row filter.

revoke all on public.tool_inventory_foreman from public, anon, authenticated;
grant select on public.tool_inventory_foreman to authenticated;
alter view public.tool_inventory_foreman set (security_barrier = true);
