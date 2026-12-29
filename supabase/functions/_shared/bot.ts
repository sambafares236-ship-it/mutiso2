// The WhatsApp assistant (moved from n8n workflow 11, 2026-12-29).
//
// The office-PC sender forwards each inbound WhatsApp text here and sends back
// whatever reply this returns. Free of Deno APIs so Vitest can test it
// (src/test/whatsappBot.test.ts); whatsapp-bot/index.ts only wires it up.
//
// Who gets answered:
//   unknown number, foreman, group, anything not text  -> no reply at all
//     (the WhatsApp number also has ordinary chats; the bot must stay quiet there)
//   contractor with no usable site                     -> short canned reply
//   contractor whose sites don't include the assistant -> short canned reply
//   contractor with assistant sites                    -> AI answer (DeepSeek), which can only
//     look up those sites (bot_query_contractor_site re-checks ownership and plan)
//
// Private per contractor: the sender's number resolves to exactly one account,
// memory is loaded only for that account, and every lookup carries its id.

import { type Deps, json, readJson, refuseUnlessSecret } from './automation.ts';

export interface BotTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface BotStore {
  /** Inserts the inbound message; 'duplicate' if this WhatsApp id was seen before. */
  recordInbound(contractorId: string, waMessageId: string, text: string): Promise<'new' | 'duplicate'>;
  /** Oldest first, excluding the message just recorded. */
  history(contractorId: string, sinceIso: string, excludeWaMessageId: string, limit: number): Promise<BotTurn[]>;
  countUserMessagesSince(contractorId: string, sinceIso: string): Promise<number>;
  recordReply(contractorId: string, text: string): Promise<void>;
}

export interface BotDeps extends Deps {
  store: BotStore;
  now?: () => Date;
}

interface Site {
  site_id: string;
  site_name: string;
  bot_active: boolean;
}

interface Contractor {
  contractor_id: string;
  full_name: string | null;
  sites: Site[];
}

export const QUERY_TYPES = [
  'attendance', 'deliveries', 'usage', 'inventory', 'incidents', 'defects', 'diary',
  'progress', 'payroll', 'visitors', 'certifications', 'permits', 'budget',
] as const;

export const MESSAGES = {
  noSites:
    "Hi! I couldn't find an active JengaOps site on your account. Once a site is approved and its subscription is current, you can ask me about it here.",
  noAssistant:
    "Hi! The WhatsApp assistant isn't included in your current plan. It comes with JengaOps Pro. Upgrade a site to Pro in the app to start asking me about it here.",
  textOnly: 'I can only read text messages for now. Please type your question.',
  rateLimited: "You've sent a lot of messages in the last hour. Please try again a little later.",
  unavailable: "Sorry, I can't answer right now. Please try again in a few minutes.",
} as const;

const KE_PHONE = /^254[17][0-9]{8}$/;
const MAX_TEXT = 2000;
const MAX_REPLY = 3500;
const HISTORY_LIMIT = 20;
const HOURLY_LIMIT = 30;
const MAX_TOOL_ROUNDS = 4;
const DEFAULT_MODEL = 'deepseek-chat';
const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const LLM_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 4096;

// Kenya is UTC+3 all year (no daylight saving).
export function nairobiDayStart(now: Date): Date {
  const shifted = new Date(now.getTime() + 3 * 3600_000);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - 3 * 3600_000);
}

export function nairobiDate(now: Date): string {
  return new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
}

// WhatsApp uses *bold* and _italic_; models like Markdown's **bold**.
export function toWhatsAppText(text: string): string {
  let t = text.replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/__(.+?)__/g, '_$1_');
  t = t.replace(/^#{1,6}\s+/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > MAX_REPLY) t = t.slice(0, MAX_REPLY - 1).trimEnd() + '…';
  return t;
}

export function systemPrompt(contractor: Contractor, sites: Site[], today: string): string {
  const list = sites.map((s) => ({ site_id: s.site_id, site_name: s.site_name }));
  return `You are the WhatsApp assistant for JengaOps, a Kenyan construction-site management app, chatting with ${contractor.full_name || 'a contractor'}, a contractor.

This contractor's sites you may answer about: ${JSON.stringify(list)}

Rules:
- If they ask about a specific site by name, match it case-insensitively against the list above and use that exact site_id when calling query_site_data.
- If they have more than one site and the question doesn't make clear which one, ask them to say which (list the names) BEFORE calling any tool.
- If they have only one site, assume every question is about it.
- NEVER invent, guess or reuse a site_id that is not in the list above.
- Use query_site_data for questions about: attendance, deliveries, usage (materials used), inventory, incidents, defects, diary (daily site activity log), progress (percent complete, milestones, overdue activities), payroll, visitors, certifications, permits, budget.
- If a query returns no data, say so plainly. Never make data up.
- If an earlier answer in this chat was wrong, say so plainly and give the right figure. Don't invent a reason for the mistake.
- Quote totals exactly as the data gives them (for example spent_to_date or all_time). Never add up a partial list such as recent_weeks and present it as a total, and follow any note in the data.
- You can only read data. You cannot change anything in JengaOps; tell them to use the app for that.
- Keep answers short and conversational, as plain WhatsApp text: no tables, no headings. Use single asterisks for *bold*, single underscores for _italic_, short lines and dash bullets.
- Amounts are Kenya shillings (KES).
- Today's date is ${today}.`;
}

function toolDeclaration(sites: Site[]) {
  return {
    type: 'function',
    function: {
      name: 'query_site_data',
      description:
        'Read real JengaOps data for one of this contractor\'s sites. site_id must be one of the site_id values in the system instructions.',
      parameters: {
        type: 'object',
        properties: {
          query_type: { type: 'string', enum: [...QUERY_TYPES], description: 'What to look up.' },
          site_id: { type: 'string', enum: sites.map((s) => s.site_id), description: 'The site, from the list in the system instructions.' },
          date_range_days: { type: 'integer', description: 'How many days back to look (1-365). Defaults to 30.' },
        },
        required: ['query_type', 'site_id'],
      },
    },
  };
}

// OpenAI-compatible chat format (DeepSeek's API uses it).
interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export function historyToMessages(system: string, history: BotTurn[], userText: string): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: system }];
  let started = false;
  for (const turn of history) {
    if (!started && turn.role !== 'user') continue; // history always starts with the contractor
    started = true;
    out.push({ role: turn.role, content: turn.content });
  }
  out.push({ role: 'user', content: userText });
  return out;
}

async function runTool(contractorId: string, args: Record<string, unknown> | undefined, sites: Site[], deps: BotDeps): Promise<unknown> {
  const queryType = String(args?.query_type ?? '');
  const siteId = String(args?.site_id ?? '');
  if (!(QUERY_TYPES as readonly string[]).includes(queryType)) return { error: `query_type must be one of: ${QUERY_TYPES.join(', ')}` };
  // The model may only touch the sites it was given; the RPC checks the plan again.
  if (!sites.some((s) => s.site_id === siteId)) return { error: 'site_id is not one of this contractor\'s sites' };
  let days = Number(args?.date_range_days ?? 30);
  if (!Number.isFinite(days)) days = 30;
  days = Math.min(365, Math.max(1, Math.round(days)));
  // bot_query_contractor_site re-checks in the database that this contractor owns the site.
  const { data, error } = await deps.rpc('bot_query_contractor_site', {
    p_contractor_id: contractorId, p_query_type: queryType, p_site_id: siteId, p_date_range_days: days,
  });
  if (error) {
    console.error('bot_query_contractor_site failed:', error.message);
    return { error: 'lookup failed' };
  }
  return data ?? { result: 'no data' };
}

async function callModel(body: Record<string, unknown>, deps: BotDeps): Promise<{ content: string | null; tool_calls?: ToolCall[]; truncated: boolean }> {
  const base = (deps.env('DEEPSEEK_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  try {
    const res = await deps.fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deps.env('DEEPSEEK_API_KEY') ?? ''}` },
      body: JSON.stringify({ model: deps.env('DEEPSEEK_MODEL') || DEFAULT_MODEL, ...body }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}: ${text.slice(0, 300)}`);
    const choice = JSON.parse(text)?.choices?.[0];
    const msg = choice?.message;
    if (!msg) throw new Error('DeepSeek returned no message');
    return {
      content: msg.content ?? null,
      tool_calls: Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : undefined,
      truncated: choice.finish_reason === 'length',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function answer(contractor: Contractor, sites: Site[], history: BotTurn[], userText: string, deps: BotDeps): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const messages = historyToMessages(systemPrompt(contractor, sites, nairobiDate(now)), history, userText);
  const tools = [toolDeclaration(sites)];
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const last = round === MAX_TOOL_ROUNDS;
    // Generous: the model thinks before answering and that counts against this limit.
    const msg = await callModel({ messages, temperature: 0.3, max_tokens: MAX_OUTPUT_TOKENS, ...(last ? {} : { tools }) }, deps);
    if (!msg.tool_calls || last) {
      const text = (msg.content ?? '').trim();
      if (!text) throw new Error('DeepSeek returned an empty answer');
      // Never send half a sentence as if it were the whole answer.
      if (msg.truncated) {
        console.error('DeepSeek answer cut off at the length limit');
        return toWhatsAppText(text) + '\n\n_(Answer cut short. Ask me a narrower question.)_';
      }
      return toWhatsAppText(text);
    }
    messages.push({ role: 'assistant', content: msg.content, tool_calls: msg.tool_calls });
    for (const call of msg.tool_calls) {
      let args: Record<string, unknown> | undefined;
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = undefined; }
      const result = call.function.name === 'query_site_data' ? await runTool(contractor.contractor_id, args, sites, deps) : { error: 'unknown tool' };
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new Error('unreachable');
}

export type BotOutcome =
  | 'unknown_number' | 'duplicate' | 'no_sites' | 'no_assistant' | 'text_only'
  | 'rate_limited' | 'rate_limited_silent' | 'answered' | 'llm_not_configured' | 'llm_failed';

function result(reply: string | null, outcome: BotOutcome): Response {
  return json({ reply, outcome });
}

// POST { wa_message_id, phone, text | null }   header x-sender-secret
// -> { reply: string | null, outcome }
export async function handleWhatsAppBot(req: Request, deps: BotDeps): Promise<Response> {
  const refused = await refuseUnlessSecret(req, deps, 'x-sender-secret', 'WHATSAPP_SENDER_SECRET');
  if (refused) return refused;
  const body = await readJson(req);
  if (body instanceof Response) return body;

  const phone = typeof body.phone === 'string' ? body.phone : '';
  const waId = typeof body.wa_message_id === 'string' ? body.wa_message_id : '';
  const rawText = body.text;
  if (!KE_PHONE.test(phone)) return json({ error: 'phone must be 254XXXXXXXXX' }, 400);
  if (!waId || waId.length > 200) return json({ error: 'wa_message_id required' }, 400);
  if (rawText !== null && rawText !== undefined && typeof rawText !== 'string') return json({ error: 'text must be a string or null' }, 400);

  const resolved = await deps.rpc('bot_resolve_contractor', { p_phone: phone });
  if (resolved.error) {
    console.error('bot_resolve_contractor failed:', resolved.error.message);
    return json({ error: 'resolve failed' }, 500);
  }
  if (!resolved.data) return result(null, 'unknown_number');
  const contractor = resolved.data as Contractor;

  const text = typeof rawText === 'string' ? rawText.trim().slice(0, MAX_TEXT) : '';
  const stored = text || '[non-text message]';
  if ((await deps.store.recordInbound(contractor.contractor_id, waId, stored)) === 'duplicate') {
    return result(null, 'duplicate');
  }

  const now = deps.now?.() ?? new Date();
  const hourAgo = new Date(now.getTime() - 3600_000).toISOString();
  const recent = await deps.store.countUserMessagesSince(contractor.contractor_id, hourAgo);
  // Counted after recording this one: the 31st message gets one notice, later ones nothing.
  if (recent > HOURLY_LIMIT) return result(recent === HOURLY_LIMIT + 1 ? MESSAGES.rateLimited : null, recent === HOURLY_LIMIT + 1 ? 'rate_limited' : 'rate_limited_silent');

  const reply = async (textOut: string, outcome: BotOutcome) => {
    await deps.store.recordReply(contractor.contractor_id, textOut);
    return result(textOut, outcome);
  };

  if (contractor.sites.length === 0) return reply(MESSAGES.noSites, 'no_sites');
  const sites = contractor.sites.filter((s) => s.bot_active);
  if (sites.length === 0) return reply(MESSAGES.noAssistant, 'no_assistant');
  if (!text) return reply(MESSAGES.textOnly, 'text_only');

  const key = deps.env('DEEPSEEK_API_KEY');
  if (!key) {
    console.error('DEEPSEEK_API_KEY is not set');
    return result(MESSAGES.unavailable, 'llm_not_configured');
  }

  const history = await deps.store.history(
    contractor.contractor_id, nairobiDayStart(now).toISOString(), waId, HISTORY_LIMIT,
  );
  try {
    return await reply(await answer(contractor, sites, history, text, deps), 'answered');
  } catch (e) {
    console.error('assistant failed:', e instanceof Error ? e.message : e);
    return result(MESSAGES.unavailable, 'llm_failed');
  }
}
