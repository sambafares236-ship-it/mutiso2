// @vitest-environment node
//
// Tests the WhatsApp assistant (supabase/functions/_shared/bot.ts) with a fake
// database and a fake DeepSeek (OpenAI-compatible chat API). bot_resolve_contractor / bot_query_site_data are
// tested against the dev project; see 20261229120000_whatsapp_bot.sql.
import { describe, expect, it } from 'vitest';
import {
  handleWhatsAppBot,
  historyToMessages,
  MESSAGES,
  nairobiDayStart,
  toWhatsAppText,
  type BotDeps,
  type BotTurn,
} from '../../supabase/functions/_shared/bot';

// Model request bodies are inspected loosely in these tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const SECRET = 's'.repeat(40);
const say = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] });
const callTool = (args: Record<string, unknown>) => ({
  choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'query_site_data', arguments: JSON.stringify(args) } }] } }],
});

const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-29T18:00:00Z');

interface Row { role: 'user' | 'assistant'; content: string; wa?: string; at: Date }

function setup(opts: {
  contractor?: unknown;
  model?: (body: Loose, n: number) => unknown;
  env?: Record<string, string | undefined>;
  priorUserMessagesLastHour?: number;
  history?: BotTurn[];
} = {}) {
  const rows: Row[] = [];
  const rpcCalls: { fn: string; args?: Record<string, unknown> }[] = [];
  const historyFor: string[] = [];
  const modelBodies: Loose[] = [];
  const env: Record<string, string | undefined> = { WHATSAPP_SENDER_SECRET: SECRET, DEEPSEEK_API_KEY: 'k', ...opts.env };
  const deps: BotDeps = {
    env: (n) => env[n],
    now: () => NOW,
    rpc: async (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'bot_resolve_contractor') return { data: opts.contractor ?? null, error: null };
      if (fn === 'bot_query_contractor_site') return { data: { attendance: [{ date: '2026-12-29', present: 12 }] }, error: null };
      return { data: null, error: { message: 'unknown rpc' } };
    },
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      modelBodies.push(body);
      const out = opts.model ? opts.model(body, modelBodies.length) : say('Hello **there**');
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out), { status: 200 });
    }) as unknown as typeof fetch,
    store: {
      async recordInbound(_c, wa, text) {
        if (rows.some((r) => r.wa === wa)) return 'duplicate';
        rows.push({ role: 'user', content: text, wa, at: NOW });
        return 'new';
      },
      async history(c) { historyFor.push(c); return opts.history ?? []; },
      async countUserMessagesSince() { return (opts.priorUserMessagesLastHour ?? 0) + rows.filter((r) => r.role === 'user').length; },
      async recordReply(_c, text) { rows.push({ role: 'assistant', content: text, at: NOW }); },
    },
  };
  return { deps, rows, rpcCalls, modelBodies, historyFor };
}

const contractor = (sites: { site_id: string; site_name: string; bot_active: boolean }[]) => ({
  contractor_id: 'c1', full_name: 'Wanjiku', sites,
});

function req(body: unknown, secret: string | null = SECRET) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secret) headers['x-sender-secret'] = secret;
  return new Request('https://x/functions/v1/whatsapp-bot', { method: 'POST', headers, body: JSON.stringify(body) });
}

const msg = (text: string | null, id = 'wa1') => ({ wa_message_id: id, phone: '254712345678', text });

describe('whatsapp-bot', () => {
  it('refuses a missing or wrong secret, and refuses everything when unconfigured', async () => {
    const { deps } = setup();
    expect((await handleWhatsAppBot(req(msg('hi'), null), deps)).status).toBe(401);
    expect((await handleWhatsAppBot(req(msg('hi'), 'w'.repeat(40)), deps)).status).toBe(401);
    const unconfigured = setup({ env: { WHATSAPP_SENDER_SECRET: undefined } });
    expect((await handleWhatsAppBot(req(msg('hi')), unconfigured.deps)).status).toBe(503);
  });

  it('rejects malformed input', async () => {
    const { deps } = setup();
    expect((await handleWhatsAppBot(req({ ...msg('hi'), phone: '0712345678' }), deps)).status).toBe(400);
    expect((await handleWhatsAppBot(req({ ...msg('hi'), wa_message_id: '' }), deps)).status).toBe(400);
    expect((await handleWhatsAppBot(req({ ...msg('hi'), text: 5 }), deps)).status).toBe(400);
  });

  it('stays silent for numbers that are not contractors', async () => {
    const { deps, rows, modelBodies } = setup({ contractor: null });
    const res = await (await handleWhatsAppBot(req(msg('hello')), deps)).json();
    expect(res).toEqual({ reply: null, outcome: 'unknown_number' });
    expect(rows).toHaveLength(0);
    expect(modelBodies).toHaveLength(0);
  });

  it('gives canned replies for no usable site and for a plan without the assistant', async () => {
    const none = setup({ contractor: contractor([]) });
    expect(await (await handleWhatsAppBot(req(msg('hi')), none.deps)).json()).toEqual({ reply: MESSAGES.noSites, outcome: 'no_sites' });
    const basic = setup({ contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: false }]) });
    expect(await (await handleWhatsAppBot(req(msg('hi')), basic.deps)).json()).toEqual({ reply: MESSAGES.noAssistant, outcome: 'no_assistant' });
    expect(basic.modelBodies).toHaveLength(0);
  });

  it('answers once per WhatsApp message id', async () => {
    const { deps, modelBodies } = setup({ contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]) });
    const first = await (await handleWhatsAppBot(req(msg('hi')), deps)).json();
    expect(first).toEqual({ reply: 'Hello *there*', outcome: 'answered' });
    const again = await (await handleWhatsAppBot(req(msg('hi')), deps)).json();
    expect(again).toEqual({ reply: null, outcome: 'duplicate' });
    expect(modelBodies).toHaveLength(1);
  });

  it('only offers assistant sites to the model, and runs the lookup tool', async () => {
    const { deps, rpcCalls, modelBodies, rows } = setup({
      contractor: contractor([
        { site_id: SITE_A, site_name: 'Kilimani', bot_active: true },
        { site_id: SITE_B, site_name: 'Ruaka', bot_active: false },
      ]),
      model: (_b, n) => n === 1
        ? callTool({ query_type: 'attendance', site_id: SITE_A, date_range_days: 7 })
        : say('12 people were on site today.'),
    });
    const res = await (await handleWhatsAppBot(req(msg('how many people today?')), deps)).json();
    expect(res.reply).toBe('12 people were on site today.');
    const first = modelBodies[0];
    expect(first.model).toBe('deepseek-chat');
    expect(first.messages[0].role).toBe('system');
    expect(first.messages[0].content).toContain(SITE_A);
    expect(first.messages[0].content).not.toContain(SITE_B);
    expect(first.tools[0].function.parameters.properties.site_id.enum).toEqual([SITE_A]);
    expect(rpcCalls.find((c) => c.fn === 'bot_query_contractor_site')?.args).toEqual({ p_contractor_id: 'c1', p_query_type: 'attendance', p_site_id: SITE_A, p_date_range_days: 7 });
    // The tool call goes back as the assistant turn, then the result under the same id.
    const second = modelBodies[1].messages;
    expect(second.at(-2).tool_calls[0].id).toBe('call_1');
    expect(second.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(JSON.parse(second.at(-1).content).attendance[0].present).toBe(12);
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant']);
  });

  it('refuses a site id the model was not given, without calling the database', async () => {
    const { deps, rpcCalls, modelBodies } = setup({
      contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]),
      model: (_b, n) => n === 1
        ? callTool({ query_type: 'payroll', site_id: OTHER })
        : say('I can only see your own sites.'),
    });
    await handleWhatsAppBot(req(msg('payroll for the other site')), deps);
    expect(rpcCalls.some((c) => c.fn === 'bot_query_contractor_site')).toBe(false);
    expect(JSON.parse(modelBodies[1].messages.at(-1).content).error).toMatch(/not one of/);
  });

  it('replies that it reads text only', async () => {
    const { deps } = setup({ contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]) });
    expect(await (await handleWhatsAppBot(req(msg(null)), deps)).json()).toEqual({ reply: MESSAGES.textOnly, outcome: 'text_only' });
  });

  it('sends one notice at the hourly limit, then goes quiet', async () => {
    const c = contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]);
    const at = setup({ contractor: c, priorUserMessagesLastHour: 30 });
    expect(await (await handleWhatsAppBot(req(msg('x')), at.deps)).json()).toEqual({ reply: MESSAGES.rateLimited, outcome: 'rate_limited' });
    const over = setup({ contractor: c, priorUserMessagesLastHour: 31 });
    expect(await (await handleWhatsAppBot(req(msg('x')), over.deps)).json()).toEqual({ reply: null, outcome: 'rate_limited_silent' });
    expect(at.modelBodies.length + over.modelBodies.length).toBe(0);
  });

  it('says it is unavailable when the model fails or is not configured, and stores no reply', async () => {
    const c = contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]);
    const failing = setup({ contractor: c, model: () => new Response('{"error":"quota"}', { status: 429 }) });
    expect(await (await handleWhatsAppBot(req(msg('hi')), failing.deps)).json()).toEqual({ reply: MESSAGES.unavailable, outcome: 'llm_failed' });
    expect(failing.rows.map((r) => r.role)).toEqual(['user']);
    const nokey = setup({ contractor: c, env: { DEEPSEEK_API_KEY: undefined } });
    expect(await (await handleWhatsAppBot(req(msg('hi')), nokey.deps)).json()).toEqual({ reply: MESSAGES.unavailable, outcome: 'llm_not_configured' });
  });

  it('marks an answer cut off at the length limit instead of sending half a sentence silently', async () => {
    const { deps, modelBodies } = setup({
      contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]),
      model: () => ({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'Fares has the most, ahead of *Ms' } }] }),
    });
    const res = await (await handleWhatsAppBot(req(msg('who came most?')), deps)).json();
    expect(res.reply).toMatch(/Answer cut short/);
    expect(modelBodies[0].max_tokens).toBe(4096);
  });

  it('sends today\'s history to the model in order', async () => {
    const { deps, modelBodies } = setup({
      contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]),
      history: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }],
    });
    await handleWhatsAppBot(req(msg('d')), deps);
    expect(modelBodies[0].messages.slice(1)).toEqual([
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
      { role: 'user', content: 'd' },
    ]);
  });
});

describe('privacy between contractors', () => {
  it('loads memory and runs lookups only for the contractor the number belongs to', async () => {
    const { deps, rpcCalls, historyFor, modelBodies } = setup({
      contractor: { contractor_id: 'owner-of-number', full_name: 'Wanjiku', sites: [{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }] },
      model: (_b, n) => n === 1 ? callTool({ query_type: 'budget', site_id: SITE_A }) : say('ok'),
    });
    await handleWhatsAppBot(req(msg('how much have we spent?')), deps);
    expect(rpcCalls[0]).toEqual({ fn: 'bot_resolve_contractor', args: { p_phone: '254712345678' } });
    expect(historyFor).toEqual(['owner-of-number']);
    expect(rpcCalls.find((c) => c.fn === 'bot_query_contractor_site')?.args?.p_contractor_id).toBe('owner-of-number');
    expect(modelBodies[0].messages[0].content).toContain('Wanjiku');
  });
});

describe('bot helpers', () => {
  it('drops leading assistant turns from history', () => {
    expect(historyToMessages('sys', [{ role: 'assistant', content: 'x' }], 'y')).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'y' },
    ]);
  });
  it('converts Markdown to WhatsApp formatting', () => {
    expect(toWhatsAppText('## Title\n**Bold** and __it__\n\n\n\nend')).toBe('Title\n*Bold* and _it_\n\nend');
  });
  it('starts the day at midnight Nairobi time', () => {
    expect(nairobiDayStart(new Date('2026-12-29T22:30:00Z')).toISOString()).toBe('2026-12-29T21:00:00.000Z');
    expect(nairobiDayStart(new Date('2026-12-29T20:59:00Z')).toISOString()).toBe('2026-12-28T21:00:00.000Z');
  });
});
