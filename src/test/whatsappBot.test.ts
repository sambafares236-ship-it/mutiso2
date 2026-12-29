// @vitest-environment node
//
// Tests the WhatsApp assistant (supabase/functions/_shared/bot.ts) with a fake
// database and a fake Gemini. bot_resolve_contractor / bot_query_site_data are
// tested against the dev project; see 20261229120000_whatsapp_bot.sql.
import { describe, expect, it } from 'vitest';
import {
  handleWhatsAppBot,
  historyToContents,
  MESSAGES,
  nairobiDayStart,
  toWhatsAppText,
  type BotDeps,
  type BotTurn,
} from '../../supabase/functions/_shared/bot';

// Gemini request bodies are inspected loosely in these tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const SECRET = 's'.repeat(40);
const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-29T18:00:00Z');

interface Row { role: 'user' | 'assistant'; content: string; wa?: string; at: Date }

function setup(opts: {
  contractor?: unknown;
  gemini?: (body: Loose, n: number) => unknown;
  env?: Record<string, string | undefined>;
  priorUserMessagesLastHour?: number;
  history?: BotTurn[];
} = {}) {
  const rows: Row[] = [];
  const rpcCalls: { fn: string; args?: Record<string, unknown> }[] = [];
  const geminiBodies: Loose[] = [];
  const env: Record<string, string | undefined> = { WHATSAPP_SENDER_SECRET: SECRET, GEMINI_API_KEY: 'k', ...opts.env };
  const deps: BotDeps = {
    env: (n) => env[n],
    now: () => NOW,
    rpc: async (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'bot_resolve_contractor') return { data: opts.contractor ?? null, error: null };
      if (fn === 'bot_query_site_data') return { data: { attendance: [{ date: '2026-12-29', present: 12 }] }, error: null };
      return { data: null, error: { message: 'unknown rpc' } };
    },
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      geminiBodies.push(body);
      const out = opts.gemini ? opts.gemini(body, geminiBodies.length) : { candidates: [{ content: { role: 'model', parts: [{ text: 'Hello **there**' }] } }] };
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out), { status: 200 });
    }) as unknown as typeof fetch,
    store: {
      async recordInbound(_c, wa, text) {
        if (rows.some((r) => r.wa === wa)) return 'duplicate';
        rows.push({ role: 'user', content: text, wa, at: NOW });
        return 'new';
      },
      async history() { return opts.history ?? []; },
      async countUserMessagesSince() { return (opts.priorUserMessagesLastHour ?? 0) + rows.filter((r) => r.role === 'user').length; },
      async recordReply(_c, text) { rows.push({ role: 'assistant', content: text, at: NOW }); },
    },
  };
  return { deps, rows, rpcCalls, geminiBodies };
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
    const { deps, rows, geminiBodies } = setup({ contractor: null });
    const res = await (await handleWhatsAppBot(req(msg('hello')), deps)).json();
    expect(res).toEqual({ reply: null, outcome: 'unknown_number' });
    expect(rows).toHaveLength(0);
    expect(geminiBodies).toHaveLength(0);
  });

  it('gives canned replies for no usable site and for a plan without the assistant', async () => {
    const none = setup({ contractor: contractor([]) });
    expect(await (await handleWhatsAppBot(req(msg('hi')), none.deps)).json()).toEqual({ reply: MESSAGES.noSites, outcome: 'no_sites' });
    const basic = setup({ contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: false }]) });
    expect(await (await handleWhatsAppBot(req(msg('hi')), basic.deps)).json()).toEqual({ reply: MESSAGES.noAssistant, outcome: 'no_assistant' });
    expect(basic.geminiBodies).toHaveLength(0);
  });

  it('answers once per WhatsApp message id', async () => {
    const { deps, geminiBodies } = setup({ contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]) });
    const first = await (await handleWhatsAppBot(req(msg('hi')), deps)).json();
    expect(first).toEqual({ reply: 'Hello *there*', outcome: 'answered' });
    const again = await (await handleWhatsAppBot(req(msg('hi')), deps)).json();
    expect(again).toEqual({ reply: null, outcome: 'duplicate' });
    expect(geminiBodies).toHaveLength(1);
  });

  it('only offers assistant sites to the model, and runs the lookup tool', async () => {
    const { deps, rpcCalls, geminiBodies, rows } = setup({
      contractor: contractor([
        { site_id: SITE_A, site_name: 'Kilimani', bot_active: true },
        { site_id: SITE_B, site_name: 'Ruaka', bot_active: false },
      ]),
      gemini: (_b, n) => n === 1
        ? { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'query_site_data', args: { query_type: 'attendance', site_id: SITE_A, date_range_days: 7 } }, thoughtSignature: 'sig' }] } }] }
        : { candidates: [{ content: { role: 'model', parts: [{ text: '12 people were on site today.' }] } }] },
    });
    const res = await (await handleWhatsAppBot(req(msg('how many people today?')), deps)).json();
    expect(res.reply).toBe('12 people were on site today.');
    const first = geminiBodies[0];
    expect(first.systemInstruction.parts[0].text).toContain(SITE_A);
    expect(first.systemInstruction.parts[0].text).not.toContain(SITE_B);
    expect(first.tools[0].functionDeclarations[0].parameters.properties.site_id.enum).toEqual([SITE_A]);
    expect(rpcCalls.find((c) => c.fn === 'bot_query_site_data')?.args).toEqual({ p_query_type: 'attendance', p_site_id: SITE_A, p_date_range_days: 7 });
    // The model turn is sent back as returned (signature included), then the tool result.
    const second = geminiBodies[1].contents;
    expect(second[second.length - 2].parts[0].thoughtSignature).toBe('sig');
    expect(second[second.length - 1].parts[0].functionResponse.response.result.attendance[0].present).toBe(12);
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant']);
  });

  it('refuses a site id the model was not given, without calling the database', async () => {
    const { deps, rpcCalls, geminiBodies } = setup({
      contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]),
      gemini: (_b, n) => n === 1
        ? { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'query_site_data', args: { query_type: 'payroll', site_id: OTHER } } }] } }] }
        : { candidates: [{ content: { role: 'model', parts: [{ text: 'I can only see your own sites.' }] } }] },
    });
    await handleWhatsAppBot(req(msg('payroll for the other site')), deps);
    expect(rpcCalls.some((c) => c.fn === 'bot_query_site_data')).toBe(false);
    expect(geminiBodies[1].contents.at(-1).parts[0].functionResponse.response.result.error).toMatch(/not one of/);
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
    expect(at.geminiBodies.length + over.geminiBodies.length).toBe(0);
  });

  it('says it is unavailable when Gemini fails or is not configured, and stores no reply', async () => {
    const c = contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]);
    const failing = setup({ contractor: c, gemini: () => new Response('{"error":"quota"}', { status: 429 }) });
    expect(await (await handleWhatsAppBot(req(msg('hi')), failing.deps)).json()).toEqual({ reply: MESSAGES.unavailable, outcome: 'llm_failed' });
    expect(failing.rows.map((r) => r.role)).toEqual(['user']);
    const nokey = setup({ contractor: c, env: { GEMINI_API_KEY: undefined } });
    expect(await (await handleWhatsAppBot(req(msg('hi')), nokey.deps)).json()).toEqual({ reply: MESSAGES.unavailable, outcome: 'llm_not_configured' });
  });

  it('sends today\'s history to the model as alternating turns', async () => {
    const { deps, geminiBodies } = setup({
      contractor: contractor([{ site_id: SITE_A, site_name: 'Kilimani', bot_active: true }]),
      history: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }],
    });
    await handleWhatsAppBot(req(msg('d')), deps);
    expect(geminiBodies[0].contents).toEqual([
      { role: 'user', parts: [{ text: 'a' }] },
      { role: 'model', parts: [{ text: 'b' }] },
      { role: 'user', parts: [{ text: 'c' }, { text: 'd' }] },
    ]);
  });
});

describe('bot helpers', () => {
  it('drops leading model turns from history', () => {
    expect(historyToContents([{ role: 'assistant', content: 'x' }], 'y')).toEqual([{ role: 'user', parts: [{ text: 'y' }] }]);
  });
  it('converts Markdown to WhatsApp formatting', () => {
    expect(toWhatsAppText('## Title\n**Bold** and __it__\n\n\n\nend')).toBe('Title\n*Bold* and _it_\n\nend');
  });
  it('starts the day at midnight Nairobi time', () => {
    expect(nairobiDayStart(new Date('2026-12-29T22:30:00Z')).toISOString()).toBe('2026-12-29T21:00:00.000Z');
    expect(nairobiDayStart(new Date('2026-12-29T20:59:00Z')).toISOString()).toBe('2026-12-28T21:00:00.000Z');
  });
});
