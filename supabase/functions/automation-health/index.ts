// automation-health: see ../_shared/automation.ts for what it does and how it is
// secured. verify_jwt = false (config.toml): callers are pg_cron and the
// local WhatsApp sender, neither of which has a Supabase session; the
// handler checks its own secret instead.
//
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected by the Edge Runtime.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { handleAutomationHealth } from '../_shared/automation.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

Deno.serve((req) =>
  handleAutomationHealth(req, {
    rpc: async (fn, args) => {
      const { data, error } = await supabase.rpc(fn, args);
      return { data, error };
    },
    env: (name) => Deno.env.get(name),
    fetch,
  }),
);
