import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInboundHandler, createLidResolver, parseEvolutionEvent, startInboundServer } from '../src/inbound.mjs';

const NOW = 1_800_000_000;
const ev = (data, event = 'messages.upsert') => ({ event, instance: 'jengaops-main', data });
const base = ({ key = {}, ...over } = {}) => ({
  message: { conversation: 'how many workers today?' },
  messageTimestamp: NOW - 5,
  ...over,
  key: { remoteJid: '254712345678@s.whatsapp.net', fromMe: false, id: 'ABC', ...key },
});

test('parses a text message from a person', () => {
  assert.deepEqual(parseEvolutionEvent(ev(base()), NOW), { waMessageId: 'ABC', phone: '254712345678', text: 'how many workers today?' });
  const ext = base({ message: { extendedTextMessage: { text: 'reply text' } } });
  assert.equal(parseEvolutionEvent(ev(ext), NOW).text, 'reply text');
  assert.equal(parseEvolutionEvent({ event: 'MESSAGES_UPSERT', data: base() }, NOW).phone, '254712345678');
});

test('ignores our own messages, groups, broadcasts, other events and old history', () => {
  assert.equal(parseEvolutionEvent(ev(base({ key: { fromMe: true } })), NOW), null);
  assert.equal(parseEvolutionEvent(ev(base({ key: { remoteJid: '1203630@g.us' } })), NOW), null);
  assert.equal(parseEvolutionEvent(ev(base({ key: { remoteJid: 'status@broadcast' } })), NOW), null);
  assert.equal(parseEvolutionEvent(ev(base(), 'messages.update'), NOW), null);
  assert.equal(parseEvolutionEvent(ev(base({ messageTimestamp: NOW - 3600 })), NOW), null);
  assert.equal(parseEvolutionEvent(ev(base({ message: { reactionMessage: { text: '👍' } } })), NOW), null);
  assert.equal(parseEvolutionEvent(ev(base({ key: { remoteJid: '447700900123@s.whatsapp.net' } })), NOW), null, 'non-Kenyan numbers are ignored');
});

test('finds the phone number behind a @lid id, and marks non-text as null text', () => {
  const lid = base({ key: { remoteJid: '1234567890@lid', remoteJidAlt: '254700111222@s.whatsapp.net' } });
  assert.equal(parseEvolutionEvent(ev(lid), NOW).phone, '254700111222');
  assert.equal(parseEvolutionEvent(ev(base({ key: { remoteJid: '1234567890@lid' } })), NOW), null);
  const photo = base({ message: { imageMessage: { mimetype: 'image/jpeg' } } });
  assert.equal(parseEvolutionEvent(ev(photo), NOW).text, null);
});

test('sends the reply, keeps per-phone order, and sends nothing when the bot stays silent', async () => {
  const sent = [];
  const log = { log() {}, error() {} };
  const provider = { sendText: async (phone, text) => { sent.push([phone, text]); return { ok: true }; } };
  const askBot = async (m) => {
    if (m.text === 'slow') await new Promise((r) => setTimeout(r, 50));
    return m.text === 'silent' ? { reply: null, outcome: 'unknown_number' } : { reply: `re:${m.text}`, outcome: 'answered' };
  };
  const handle = createInboundHandler({ askBot, provider, log });
  await Promise.all([
    handle({ waMessageId: '1', phone: '254712345678', text: 'slow' }),
    handle({ waMessageId: '2', phone: '254712345678', text: 'fast' }),
    handle({ waMessageId: '3', phone: '254799999999', text: 'silent' }),
  ]);
  assert.deepEqual(sent, [['254712345678', 're:slow'], ['254712345678', 're:fast']]);
});

test('a bot error is logged, not thrown', async () => {
  const errors = [];
  const handle = createInboundHandler({
    askBot: async () => { throw new Error('boom'); },
    provider: { sendText: async () => ({ ok: true }) },
    log: { log() {}, error: (e) => errors.push(e) },
  });
  await handle({ waMessageId: '9', phone: '254712345678', text: 'x' });
  assert.match(errors[0], /boom/);
});

test('the webhook endpoint needs the token path and answers at once', async () => {
  const got = [];
  const server = startInboundServer({ port: 0, token: 't'.repeat(30), onMessage: (m) => got.push(m), log: { error() {} } });
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify(ev(base({ messageTimestamp: Math.floor(Date.now() / 1000) })));
  assert.equal((await fetch(`${url}/evolution/wrong`, { method: 'POST', body })).status, 404);
  assert.equal((await fetch(`${url}/evolution/${'t'.repeat(30)}`, { method: 'GET' })).status, 404);
  assert.equal((await fetch(`${url}/evolution/${'t'.repeat(30)}`, { method: 'POST', body })).status, 200);
  await new Promise((r) => setTimeout(r, 20));
  server.close();
  assert.equal(got.length, 1);
  assert.equal(got[0].phone, '254712345678');
});

test('maps a bare @lid sender to its phone number from the WhatsApp session files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lid-'));
  mkdirSync(join(dir, 'instance-uuid'));
  writeFileSync(join(dir, 'instance-uuid', 'lid-mapping-231709291335758_reverse.json'), '"254700920985"');
  const resolve = createLidResolver(dir);
  const lid = base({ key: { remoteJid: '231709291335758@lid', addressingMode: 'lid' } });
  assert.equal(parseEvolutionEvent(ev(lid), NOW, resolve).phone, '254700920985');
  assert.equal(parseEvolutionEvent(ev(base({ key: { remoteJid: '999999999999@lid' } })), NOW, resolve), null);
  assert.equal(resolve('../../etc/passwd'), null);
});
