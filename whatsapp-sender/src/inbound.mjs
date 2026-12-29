// Inbound WhatsApp -> the whatsapp-bot edge function -> reply on WhatsApp.
//
// Evolution posts every new message to this service over the private Docker
// network (webhook http://sender:3000/evolution/<INBOUND_TOKEN>; the port is
// not published to the PC or the internet). Each real text from a person is
// forwarded to whatsapp-bot with the sender's own secret, and the reply (if
// any) is sent back. whatsapp-bot decides who is answered; this file only
// filters out what is clearly not a person writing to us.

import { createServer } from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const KE_PHONE = /^254[17][0-9]{8}$/;
const MAX_AGE_SECONDS = 300;
const MAX_BODY_BYTES = 1_000_000;

function phoneFromJid(jid) {
  if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null;
  const digits = jid.split('@')[0].split(':')[0];
  return KE_PHONE.test(digits) ? digits : null;
}

function textOf(message) {
  if (!message || typeof message !== 'object') return null;
  const t = message.conversation ?? message.extendedTextMessage?.text ?? null;
  return typeof t === 'string' && t.trim() ? t : null;
}

// Returns { waMessageId, phone, text } for a message a person sent us, else null.
// text is null for non-text messages (photos, voice notes, stickers...).
// WhatsApp's session keeps lid-mapping-<lid>_reverse.json -> "<phone>" for every
// contact it has linked. The sender mounts Evolution's instance folder read-only
// to use it when a message arrives addressed by @lid with no phone number on it.
export function createLidResolver(dir) {
  const cache = new Map();
  return (lid) => {
    if (!/^[0-9]{5,25}$/.test(lid)) return null;
    if (cache.has(lid)) return cache.get(lid);
    let subdirs = [];
    try { subdirs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return null; }
    for (const sub of subdirs) {
      try {
        const pn = String(JSON.parse(readFileSync(join(dir, sub, `lid-mapping-${lid}_reverse.json`), 'utf8')));
        if (/^[0-9]{8,15}$/.test(pn)) { cache.set(lid, pn); return pn; }
      } catch { /* not in this instance */ }
    }
    return null;
  };
}

export function parseEvolutionEvent(body, nowSeconds = Math.floor(Date.now() / 1000), resolveLid = () => null) {
  if (!body || typeof body !== 'object') return null;
  const event = String(body.event ?? '').toLowerCase().replace(/_/g, '.');
  if (event !== 'messages.upsert') return null;
  const data = Array.isArray(body.data) ? body.data[0] : body.data;
  const key = data?.key;
  if (!key || key.fromMe === true || typeof key.id !== 'string') return null;
  const jid = key.remoteJid;
  if (typeof jid !== 'string' || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return null;
  // Newer WhatsApp accounts can appear as a private "@lid" id; the phone number is then in an alt field.
  let phone = phoneFromJid(jid) ?? phoneFromJid(key.remoteJidAlt) ?? phoneFromJid(key.senderPn) ?? phoneFromJid(data.senderPn);
  if (!phone && jid.endsWith('@lid')) {
    const pn = resolveLid(jid.split('@')[0].split(':')[0]);
    if (pn) phone = phoneFromJid(`${pn}@s.whatsapp.net`);
  }
  if (!phone) return null;
  // Ignore anything old (history replayed after a reconnect).
  const ts = Number(data.messageTimestamp);
  if (Number.isFinite(ts) && ts > 0 && nowSeconds - ts > MAX_AGE_SECONDS) return null;
  if (data.messageType === 'protocolMessage' || data.message?.protocolMessage || data.message?.reactionMessage) return null;
  return { waMessageId: key.id, phone, text: textOf(data.message) };
}

export function createBotClient({ url, secret, fetchImpl = fetch, timeoutMs = 90000 }) {
  return async ({ waMessageId, phone, text }) => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sender-secret': secret },
      body: JSON.stringify({ wa_message_id: waMessageId, phone, text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`whatsapp-bot -> ${res.status}: ${body.slice(0, 200)}`);
    return JSON.parse(body);
  };
}

// One conversation at a time per phone, so replies keep the order of the questions.
export function createInboundHandler({ askBot, provider, log = console }) {
  const chains = new Map();
  const handle = async (msg) => {
    const out = await askBot(msg);
    if (!out?.reply) {
      log.log(`inbound ${msg.waMessageId}: ${out?.outcome ?? 'no reply'}`);
      return;
    }
    const sent = await provider.sendText(msg.phone, out.reply);
    log.log(`inbound ${msg.waMessageId}: ${out.outcome}, reply ${sent.ok ? 'sent' : 'FAILED ' + sent.error}`);
  };
  return (msg) => {
    const prev = chains.get(msg.phone) ?? Promise.resolve();
    const next = prev.then(() => handle(msg)).catch((e) => log.error(`inbound ${msg.waMessageId} failed: ${e.message}`));
    chains.set(msg.phone, next);
    next.finally(() => { if (chains.get(msg.phone) === next) chains.delete(msg.phone); });
    return next;
  };
}

// A message from someone else that was skipped: log its addressing (never its text),
// so a sender we can't map to a phone number is visible.
function logSkipped(body, log) {
  const data = Array.isArray(body?.data) ? body.data[0] : body?.data;
  if (String(body?.event ?? '').toLowerCase().replace(/_/g, '.') !== 'messages.upsert' || !data?.key || data.key.fromMe) return;
  const { remoteJid, remoteJidAlt, senderPn, senderLid, participant, addressingMode } = data.key;
  log.log(`skipped inbound: ${JSON.stringify({ remoteJid, remoteJidAlt, senderPn, senderLid, participant, addressingMode, dataSenderPn: data.senderPn, dataKeys: Object.keys(data) })}`);
}

export function startInboundServer({ port = 3000, token, onMessage, resolveLid, log = console }) {
  const path = `/evolution/${token}`;
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== path) {
      res.writeHead(404).end();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      // Answer Evolution straight away; the bot can take several seconds.
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const msg = parseEvolutionEvent(body, undefined, resolveLid);
        if (msg) onMessage(msg);
        else logSkipped(body, log);
      } catch (e) {
        log.error(`bad webhook body: ${e.message}`);
      }
    });
  });
  server.listen(port);
  return server;
}
