-- On prod, 20261229100100 (lock-down) was applied before 20261229100000
-- (capture), because the lock-down was urgent. The capture's
-- `create or replace view` then reset the view's options, dropping
-- security_barrier. Grants survive a replace, so the write lock-down held.
-- This puts the option back; it is a no-op wherever it is already set.
alter view public.tool_inventory_foreman set (security_barrier = true);
