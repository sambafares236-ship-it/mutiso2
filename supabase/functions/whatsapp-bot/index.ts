// whatsapp-bot: the WhatsApp assistant. See ../_shared/bot.ts for what it does.
// verify_jwt = false (config.toml): the caller is the local WhatsApp sender,
// which has no Supabase session; the handler checks x-sender-secret itself.
//
// Secrets: WHATSAPP_SENDER_SECRET (shared with send-messages), DEEPSEEK_API_KEY,
// optional DEEPSEEK_MODEL, DEEPSEEK_BASE_URL. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { handleWhatsAppBot, type BotStore } from '../_shared/bot.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

const store: BotStore = {
  async recordInbound(contractorId, waMessageId, text) {
    const { error } = await supabase
      .from('bot_message')
      .insert({ contractor_id: contractorId, wa_message_id: waMessageId, role: 'user', content: text });
    if (!error) return 'new';
    if (error.code === '23505') return 'duplicate';
    throw new Error(`bot_message insert failed: ${error.message}`);
  },
  async history(contractorId, sinceIso, excludeWaMessageId, limit) {
    const { data, error } = await supabase
      .from('bot_message')
      .select('role, content, wa_message_id')
      .eq('contractor_id', contractorId)
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(limit + 1);
    if (error) throw new Error(`bot_message history failed: ${error.message}`);
    return (data ?? [])
      .filter((r) => r.wa_message_id !== excludeWaMessageId)
      .slice(0, limit)
      .reverse()
      .map((r) => ({ role: r.role as 'user' | 'assistant', content: r.content as string }));
  },
  async countUserMessagesSince(contractorId, sinceIso) {
    const { count, error } = await supabase
      .from('bot_message')
      .select('id', { count: 'exact', head: true })
      .eq('contractor_id', contractorId)
      .eq('role', 'user')
      .gte('created_at', sinceIso);
    if (error) throw new Error(`bot_message count failed: ${error.message}`);
    return count ?? 0;
  },
  async recordReply(contractorId, text) {
    const { error } = await supabase
      .from('bot_message')
      .insert({ contractor_id: contractorId, role: 'assistant', content: text });
    if (error) console.error('bot_message reply insert failed:', error.message);
  },
};

Deno.serve(async (req) => {
  try {
    return await handleWhatsAppBot(req, {
      rpc: async (fn, args) => {
        const { data, error } = await supabase.rpc(fn, args);
        return { data, error };
      },
      env: (name) => Deno.env.get(name),
      fetch,
      store,
    });
  } catch (e) {
    console.error('whatsapp-bot failed:', e instanceof Error ? e.message : e);
    return new Response(JSON.stringify({ error: 'internal error' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
});
