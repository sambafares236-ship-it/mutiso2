// @vitest-environment node
//
// Tests the request handling behind the send-messages and automation-health
// edge functions (supabase/functions/_shared/automation.ts) with a fake
// database and a fake Resend. The database functions themselves are tested
// against the dev project; see 20261229110000_message_outbox.sql.
import { describe, expect, it } from 'vitest';
import {
  handleAutomationHealth,
  handleSendMessages,
  secretMatches,
  type Deps,
} from '../../supabase/functions/_shared/automation';

const SENDER_SECRET = 's'.repeat(40);
const CRON_SECRET = 'c'.repeat(40);

interface Call {
  fn: string;
  args?: Record<string, unknown>;
}

function makeDeps(overrides: { env?: Record<string, string | undefined>; rpcData?: Record<string, unknown>; fetch?: typeof fetch } = {}) {
  const calls: Call[] = [];
  const env: Record<string, string | undefined> = {
    WHATSAPP_SENDER_SECRET: SENDER_SECRET,
    AUTOMATION_CRON_SECRET: CRON_SECRET,
    ...overrides.env,
  };
  const deps: Deps = {
    rpc: async (fn, args) => {
      calls.push({ fn, args });
      return { data: overrides.rpcData?.[fn] ?? null, error: null };
    },
    env: (name) => env[name],
    fetch: overrides.fetch ?? (async () => { throw new Error('unexpected fetch'); }),
  };
  return { deps, calls };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://example.test/functions/v1/x', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('secretMatches', () => {
  it('accepts only the exact secret', async () => {
    expect(await secretMatches(SENDER_SECRET, SENDER_SECRET)).toBe(true);
    expect(await secretMatches(SENDER_SECRET + 'x', SENDER_SECRET)).toBe(false);
    expect(await secretMatches(SENDER_SECRET.slice(1), SENDER_SECRET)).toBe(false);
    expect(await secretMatches('', SENDER_SECRET)).toBe(false);
    expect(await secretMatches(null, SENDER_SECRET)).toBe(false);
  });
});

describe('a wrong or missing secret is refused', () => {
  const cases: Array<[string, (req: Request, deps: Deps) => Promise<Response>, unknown, string]> = [
    ['send-messages claim', handleSendMessages, { action: 'claim' }, 'x-sender-secret'],
    ['send-messages report', handleSendMessages, { action: 'report', id: '00000000-0000-0000-0000-000000000000', success: true }, 'x-sender-secret'],
    ['send-messages heartbeat', handleSendMessages, { action: 'heartbeat', status: 'open' }, 'x-sender-secret'],
    ['send-messages send-email', handleSendMessages, { action: 'send-email' }, 'x-cron-secret'],
    ['automation-health', handleAutomationHealth, {}, 'x-cron-secret'],
  ];

  for (const [name, handler, body, header] of cases) {
    it(`${name}: missing, wrong, and the other secret all get 401 and touch nothing`, async () => {
      const { deps, calls } = makeDeps();
      const other = header === 'x-sender-secret' ? { 'x-cron-secret': CRON_SECRET, 'x-sender-secret': CRON_SECRET } : { 'x-sender-secret': SENDER_SECRET, 'x-cron-secret': SENDER_SECRET };
      for (const headers of [{}, { [header]: 'wrong' }, { [header]: '' }, other]) {
        const res = await handler(post(body, headers), deps);
        expect(res.status, JSON.stringify(headers)).toBe(401);
      }
      expect(calls).toEqual([]);
    });

    it(`${name}: refuses everything (503) when its secret isn't configured`, async () => {
      const envName = header === 'x-sender-secret' ? 'WHATSAPP_SENDER_SECRET' : 'AUTOMATION_CRON_SECRET';
      for (const value of [undefined, 'too-short']) {
        const { deps, calls } = makeDeps({ env: { [envName]: value } });
        const res = await handler(post(body, { [header]: value ?? 'anything' }), deps);
        expect(res.status).toBe(503);
        expect(calls).toEqual([]);
      }
    });
  }

  it('rejects GET and malformed bodies before doing anything', async () => {
    const { deps, calls } = makeDeps();
    expect((await handleSendMessages(new Request('https://example.test', { method: 'GET' }), deps)).status).toBe(405);
    expect((await handleSendMessages(new Request('https://example.test', { method: 'POST', body: '{nope' }), deps)).status).toBe(400);
    expect((await handleSendMessages(post({ action: 'drop-tables' }, { 'x-sender-secret': SENDER_SECRET }), deps)).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe('send-messages for the local WhatsApp sender', () => {
  const auth = { 'x-sender-secret': SENDER_SECRET };

  it('claim only ever reaches the WhatsApp queue, and returns just what the sender needs', async () => {
    const { deps, calls } = makeDeps({
      rpcData: { claim_messages: [{ id: 'm1', channel: 'whatsapp', recipient_phone: '254712345678', recipient_email: null, body: 'hi', attempts: 1, expires_at: 'x', kind: 'k', subject: null }] },
    });
    const res = await handleSendMessages(post({ action: 'claim', channel: 'email', limit: 500 }, auth), deps);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ fn: 'claim_messages', args: { p_channel: 'whatsapp', p_limit: 10, p_lock_seconds: 120 } }]);
    expect(await res.json()).toEqual({ messages: [{ id: 'm1', recipient_phone: '254712345678', body: 'hi', attempts: 1, expires_at: 'x' }] });
  });

  it('report passes the result through and validates input', async () => {
    const { deps, calls } = makeDeps({ rpcData: { report_message_result: 'sent' } });
    const id = '0b7c3f2e-1d4a-4c7b-9a51-2f6e8d9c0a1b';
    const res = await handleSendMessages(post({ action: 'report', id, success: true, provider_message_id: 'EVO-1' }, auth), deps);
    expect(await res.json()).toEqual({ result: 'sent' });
    expect(calls[0]).toEqual({ fn: 'report_message_result', args: { p_message_id: id, p_success: true, p_provider_message_id: 'EVO-1', p_error: null } });
    expect((await handleSendMessages(post({ action: 'report', id: 'not-a-uuid', success: true }, auth), deps)).status).toBe(400);
    expect((await handleSendMessages(post({ action: 'report', id, success: 'yes' }, auth), deps)).status).toBe(400);
  });

  it('heartbeat always records the whatsapp-sender component', async () => {
    const { deps, calls } = makeDeps();
    await handleSendMessages(post({ action: 'heartbeat', status: 'open', component: 'automation-health', details: { evolution: 'open' } }, auth), deps);
    expect(calls).toEqual([{ fn: 'record_heartbeat', args: { p_component: 'whatsapp-sender', p_status: 'open', p_details: { evolution: 'open' } } }]);
    expect((await handleSendMessages(post({ action: 'heartbeat', status: 'DROP TABLE' }, auth), deps)).status).toBe(400);
  });
});

describe('send-messages email job', () => {
  const auth = { 'x-cron-secret': CRON_SECRET };
  const queued = [
    { id: 'e1', recipient_email: 'a@example.com', subject: 'Hello', body: 'one' },
    { id: 'e2', recipient_email: 'b@example.com', subject: null, body: 'two' },
  ];

  it('without RESEND_API_KEY leaves email queued and records that', async () => {
    const { deps, calls } = makeDeps();
    const res = await handleSendMessages(post({ action: 'send-email' }, auth), deps);
    expect(await res.json()).toMatchObject({ configured: false, sent: 0 });
    expect(calls.map((c) => c.fn)).toEqual(['record_heartbeat']);
    expect(calls[0].args).toMatchObject({ p_component: 'email-sender', p_status: 'not_configured' });
  });

  it('sends each claimed email once with an idempotency key, and reports success and failure', async () => {
    const sentRequests: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sentRequests.push({ headers: new Headers(init.headers), body });
      return body.to[0] === 'a@example.com'
        ? new Response(JSON.stringify({ id: 'resend-1' }), { status: 200 })
        : new Response('{"message":"domain not verified"}', { status: 403 });
    }) as unknown as typeof fetch;
    const { deps, calls } = makeDeps({
      env: { RESEND_API_KEY: 're_test', RESEND_FROM: 'JengaOps <alerts@example.com>' },
      rpcData: { claim_messages: queued },
      fetch: fakeFetch,
    });
    const res = await handleSendMessages(post({ action: 'send-email' }, auth), deps);
    expect(await res.json()).toEqual({ configured: true, sent: 1, failed: 1 });
    expect(sentRequests.map((r) => r.headers.get('Idempotency-Key'))).toEqual(['outbox-e1', 'outbox-e2']);
    expect(sentRequests[1].body.subject).toBe('JengaOps');
    const reports = calls.filter((c) => c.fn === 'report_message_result').map((c) => c.args);
    expect(reports[0]).toEqual({ p_message_id: 'e1', p_success: true, p_provider_message_id: 'resend-1', p_error: null });
    expect(reports[1]).toMatchObject({ p_message_id: 'e2', p_success: false });
    expect(String(reports[1]?.p_error)).toContain('Resend 403');
    expect(calls[0]).toEqual({ fn: 'claim_messages', args: { p_channel: 'email', p_limit: 10, p_lock_seconds: 120 } });
  });

  it('a network error is reported as a failure, not thrown', async () => {
    const { deps, calls } = makeDeps({
      env: { RESEND_API_KEY: 're_test', RESEND_FROM: 'alerts@example.com' },
      rpcData: { claim_messages: [queued[0]] },
      fetch: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch,
    });
    const res = await handleSendMessages(post({ action: 'send-email' }, auth), deps);
    expect(await res.json()).toEqual({ configured: true, sent: 0, failed: 1 });
    expect(String(calls.find((c) => c.fn === 'report_message_result')?.args?.p_error)).toContain('fetch failed');
  });
});

describe('automation-health', () => {
  it('passes the alert address and whether email can be sent', async () => {
    const { deps, calls } = makeDeps({ env: { AUTOMATION_ALERT_EMAIL: 'owner@example.com' }, rpcData: { automation_health_check: { problems: [] } } });
    const res = await handleAutomationHealth(post({}, { 'x-cron-secret': CRON_SECRET }), deps);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ fn: 'automation_health_check', args: { p_alert_email: 'owner@example.com', p_email_configured: false } }]);
  });
});
