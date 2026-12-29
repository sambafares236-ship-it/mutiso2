// Request handling for the send-messages and automation-health edge
// functions. Kept free of Deno APIs and imports so Vitest can test it in
// Node (src/test/automationFunctions.test.ts); each function's index.ts only
// wires these handlers to Deno.serve and a service-role client.
//
// Two secrets, never interchangeable:
//   WHATSAPP_SENDER_SECRET  header x-sender-secret  the local WhatsApp sender
//                           (Part 3): claim / report / heartbeat, WhatsApp only.
//                           The PC holds this, never the service key.
//   AUTOMATION_CRON_SECRET  header x-cron-secret    pg_cron via
//                           invoke_automation_function(): send-email, health.
// A missing env secret refuses everything (503) rather than letting anything in.

export interface RpcResult {
  data: unknown;
  error: { message: string } | null;
}

export interface Deps {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<RpcResult>;
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
}

const MIN_SECRET_LENGTH = 32;
const MAX_BODY_BYTES = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Compares SHA-256 digests with a constant-time loop, so neither the content
// nor the length of the expected secret leaks through timing.
export async function secretMatches(given: string | null, expected: string): Promise<boolean> {
  if (!given) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Returns a refusal Response, or null when the request carries the right secret.
export async function refuseUnlessSecret(req: Request, deps: Deps, header: string, envName: string): Promise<Response | null> {
  const expected = deps.env(envName);
  if (!expected || expected.length < MIN_SECRET_LENGTH) {
    console.error(`${envName} is not set (or shorter than ${MIN_SECRET_LENGTH} characters); refusing.`);
    return json({ error: 'not configured' }, 503);
  }
  if (!(await secretMatches(req.headers.get(header), expected))) {
    return json({ error: 'unauthorized' }, 401);
  }
  return null;
}

export async function readJson(req: Request): Promise<Record<string, unknown> | Response> {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: 'body too large' }, 413);
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json({ error: 'body must be a JSON object' }, 400);
    return parsed as Record<string, unknown>;
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }
}

function rpcFailed(fn: string, error: { message: string }): Response {
  console.error(`${fn} failed:`, error.message);
  return json({ error: `${fn} failed` }, 500);
}

// --- send-messages -----------------------------------------------------------

const SENDER_ACTIONS = new Set(['claim', 'report', 'heartbeat']);
const CRON_ACTIONS = new Set(['send-email']);

export async function handleSendMessages(req: Request, deps: Deps): Promise<Response> {
  const body = await readJson(req);
  if (body instanceof Response) return body;

  const action = body.action;
  if (typeof action !== 'string' || !(SENDER_ACTIONS.has(action) || CRON_ACTIONS.has(action))) {
    return json({ error: 'unknown action' }, 400);
  }

  const refusal = SENDER_ACTIONS.has(action)
    ? await refuseUnlessSecret(req, deps, 'x-sender-secret', 'WHATSAPP_SENDER_SECRET')
    : await refuseUnlessSecret(req, deps, 'x-cron-secret', 'AUTOMATION_CRON_SECRET');
  if (refusal) return refusal;

  switch (action) {
    case 'claim':
      return claimWhatsApp(body, deps);
    case 'report':
      return report(body, deps);
    case 'heartbeat':
      return heartbeat(body, deps);
    default:
      return sendEmail(deps);
  }
}

async function claimWhatsApp(body: Record<string, unknown>, deps: Deps): Promise<Response> {
  const limit = Number.isInteger(body.limit) ? Math.min(Math.max(body.limit as number, 1), 10) : 1;
  // The sender's secret only ever reaches the WhatsApp queue.
  const { data, error } = await deps.rpc('claim_messages', { p_channel: 'whatsapp', p_limit: limit, p_lock_seconds: 120 });
  if (error) return rpcFailed('claim_messages', error);
  const messages = ((data as Array<Record<string, unknown>>) ?? []).map((m) => ({
    id: m.id,
    recipient_phone: m.recipient_phone,
    body: m.body,
    attempts: m.attempts,
    expires_at: m.expires_at,
  }));
  return json({ messages });
}

async function report(body: Record<string, unknown>, deps: Deps): Promise<Response> {
  const { id, success, provider_message_id, error: sendError } = body;
  if (typeof id !== 'string' || !UUID.test(id) || typeof success !== 'boolean') {
    return json({ error: 'report needs id (uuid) and success (boolean)' }, 400);
  }
  const { data, error } = await deps.rpc('report_message_result', {
    p_message_id: id,
    p_success: success,
    p_provider_message_id: typeof provider_message_id === 'string' ? provider_message_id.slice(0, 200) : null,
    p_error: typeof sendError === 'string' ? sendError.slice(0, 1000) : null,
  });
  if (error) return rpcFailed('report_message_result', error);
  return json({ result: data });
}

async function heartbeat(body: Record<string, unknown>, deps: Deps): Promise<Response> {
  const status = body.status;
  if (typeof status !== 'string' || !/^[a-z_]{1,30}$/.test(status)) {
    return json({ error: 'heartbeat needs a status such as "open", "connecting" or "close"' }, 400);
  }
  const details = body.details && typeof body.details === 'object' && !Array.isArray(body.details) ? body.details : {};
  const { error } = await deps.rpc('record_heartbeat', { p_component: 'whatsapp-sender', p_status: status, p_details: details });
  if (error) return rpcFailed('record_heartbeat', error);
  return json({ ok: true });
}

interface EmailMessage {
  id: string;
  recipient_email: string;
  subject: string | null;
  body: string;
}

export function emailConfigured(deps: Deps): boolean {
  return Boolean(deps.env('RESEND_API_KEY') && deps.env('RESEND_FROM'));
}

async function sendEmail(deps: Deps): Promise<Response> {
  if (!emailConfigured(deps)) {
    // Leave email queued; the health check reports this.
    await deps.rpc('record_heartbeat', { p_component: 'email-sender', p_status: 'not_configured', p_details: { missing: 'RESEND_API_KEY and/or RESEND_FROM' } });
    return json({ configured: false, sent: 0, failed: 0, note: 'RESEND_API_KEY or RESEND_FROM not set; email stays queued' });
  }

  const { data, error } = await deps.rpc('claim_messages', { p_channel: 'email', p_limit: 10, p_lock_seconds: 120 });
  if (error) return rpcFailed('claim_messages', error);

  let sent = 0;
  let failed = 0;
  for (const m of (data as EmailMessage[]) ?? []) {
    let ok = false;
    let providerId: string | null = null;
    let problem: string | null = null;
    try {
      const res = await deps.fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${deps.env('RESEND_API_KEY')}`,
          'Content-Type': 'application/json',
          // Resend drops a repeat with the same key for 24 hours, the same as
          // a message's default lifetime, so a retry after a lost response
          // can't deliver twice.
          'Idempotency-Key': `outbox-${m.id}`,
        },
        body: JSON.stringify({
          from: deps.env('RESEND_FROM'),
          to: [m.recipient_email],
          subject: m.subject ?? 'JengaOps',
          text: m.body,
        }),
      });
      const text = await res.text();
      if (res.ok) {
        ok = true;
        try {
          providerId = (JSON.parse(text) as { id?: string }).id ?? null;
        } catch {
          providerId = null;
        }
      } else {
        problem = `Resend ${res.status}: ${text.slice(0, 500)}`;
      }
    } catch (e) {
      problem = `Resend request failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    const { error: reportError } = await deps.rpc('report_message_result', {
      p_message_id: m.id,
      p_success: ok,
      p_provider_message_id: providerId,
      p_error: problem,
    });
    if (reportError) console.error('report_message_result failed for', m.id, reportError.message);
    if (ok) sent++;
    else failed++;
  }

  await deps.rpc('record_heartbeat', { p_component: 'email-sender', p_status: 'ok', p_details: { sent, failed } });
  return json({ configured: true, sent, failed });
}

// --- automation-health ---------------------------------------------------------

export async function handleAutomationHealth(req: Request, deps: Deps): Promise<Response> {
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const refusal = await refuseUnlessSecret(req, deps, 'x-cron-secret', 'AUTOMATION_CRON_SECRET');
  if (refusal) return refusal;

  const { data, error } = await deps.rpc('automation_health_check', {
    p_alert_email: deps.env('AUTOMATION_ALERT_EMAIL') ?? null,
    p_email_configured: emailConfigured(deps),
  });
  if (error) return rpcFailed('automation_health_check', error);
  return json(data);
}
