import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createSender } from '../src/sender.mjs';
import { openSentLog } from '../src/sentLog.mjs';
import { createEvolution } from '../src/evolution.mjs';

const quiet = { info() {}, warn() {} };
const tmp = () => mkdtempSync(join(tmpdir(), 'wa-sender-'));

function fakeOutbox(messages = []) {
  const queue = [...messages];
  const o = {
    claims: 0, reports: [], heartbeats: [], failReports: 0,
    async claim() { o.claims++; return queue.length ? [queue.shift()] : []; },
    async report(id, success, extra = {}) {
      if (o.failReports > 0) { o.failReports--; throw new Error('network down'); }
      o.reports.push({ id, success, ...extra });
      return success ? 'sent' : 'retry_scheduled';
    },
    async heartbeat(status, details) { o.heartbeats.push({ status, details }); },
    requeue(m) { queue.push(m); },
  };
  return o;
}

function fakeProvider({ state = 'open', ok = true } = {}) {
  const p = {
    sends: [], state,
    async connectionState() { return p.state; },
    async sendText(phone, text) {
      p.sends.push({ phone, text });
      return ok ? { ok: true, providerMessageId: `EVO-${p.sends.length}`, error: null } : { ok: false, providerMessageId: null, error: 'Evolution 400: not on WhatsApp' };
    },
  };
  return p;
}

const msg = { id: '11111111-1111-1111-1111-111111111111', recipient_phone: '254712345678', body: 'Hello', attempts: 1 };

test('sends a claimed message once and reports it with the provider id', async () => {
  const dir = tmp();
  const outbox = fakeOutbox([msg]);
  const provider = fakeProvider();
  const s = createSender({ outbox, provider, sentLog: openSentLog(dir), log: quiet });
  assert.equal(await s.tick(), 'sent');
  assert.deepEqual(provider.sends, [{ phone: '254712345678', text: 'Hello' }]);
  assert.deepEqual(outbox.reports, [{ id: msg.id, success: true, providerMessageId: 'EVO-1' }]);
  assert.equal(await s.tick(), 'idle');
  rmSync(dir, { recursive: true });
});

test('does not claim anything while WhatsApp is disconnected', async () => {
  const outbox = fakeOutbox([msg]);
  const provider = fakeProvider({ state: 'close' });
  const s = createSender({ outbox, provider, sentLog: openSentLog(tmp()), log: quiet });
  assert.equal(await s.tick(), 'not_connected');
  assert.equal(outbox.claims, 0);
  assert.equal(provider.sends.length, 0);
});

test('killed straight after a send: a restart reports it, and never sends it twice', async () => {
  const dir = tmp();
  const outbox = fakeOutbox([msg]);
  const provider = fakeProvider();
  outbox.failReports = 1; // the report after sending is lost (crash / network)
  const first = createSender({ outbox, provider, sentLog: openSentLog(dir), log: quiet });
  assert.equal(await first.tick(), 'sent');
  assert.equal(outbox.reports.length, 0);

  // "Restart": a new process reading the same state directory.
  const second = createSender({ outbox, provider, sentLog: openSentLog(dir), log: quiet });
  await second.tick();
  assert.deepEqual(outbox.reports, [{ id: msg.id, success: true, providerMessageId: 'EVO-1' }]);

  // The outbox's lock ran out meanwhile and it hands the same message back.
  outbox.requeue(msg);
  const third = createSender({ outbox, provider, sentLog: openSentLog(dir), log: quiet });
  assert.equal(await third.tick(), 'already_sent');
  assert.equal(provider.sends.length, 1, 'sent exactly once');
  rmSync(dir, { recursive: true });
});

test('a failed send is reported as a failure so the outbox can retry it', async () => {
  const outbox = fakeOutbox([msg]);
  const s = createSender({ outbox, provider: fakeProvider({ ok: false }), sentLog: openSentLog(tmp()), log: quiet });
  assert.equal(await s.tick(), 'failed');
  assert.equal(outbox.reports[0].success, false);
  assert.match(outbox.reports[0].error, /not on WhatsApp/);
});

test('waits 3 to 6 seconds between messages', () => {
  for (const r of [0, 0.5, 0.999999]) {
    const g = createSender({ outbox: fakeOutbox(), provider: fakeProvider(), sentLog: openSentLog(tmp()), random: () => r }).gap();
    assert.ok(g >= 3000 && g <= 6000, String(g));
  }
});

test('heartbeat reports Evolution connection state', async () => {
  const outbox = fakeOutbox();
  const provider = fakeProvider({ state: 'connecting' });
  await createSender({ outbox, provider, sentLog: openSentLog(tmp()), log: quiet }).heartbeat();
  assert.equal(outbox.heartbeats[0].status, 'connecting');
  assert.equal(outbox.heartbeats[0].details.evolution, 'connecting');
});

test('a torn last line in the sent log (crash mid-write) is ignored', () => {
  const dir = tmp();
  const log = openSentLog(dir);
  log.recordSent('a', 'EVO-A');
  appendFileSync(join(dir, 'sent-log.jsonl'), '{"type":"sent","id":"b"');
  const reopened = openSentLog(dir);
  assert.equal(reopened.get('a').providerMessageId, 'EVO-A');
  assert.equal(reopened.get('b'), undefined);
  rmSync(dir, { recursive: true });
});

test('Evolution module: connection state, send, and errors (real HTTP)', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, apikey: req.headers.apikey, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/instance/connectionState/jengaops-main') return res.end('{"instance":{"instanceName":"jengaops-main","state":"open"}}');
      if (req.url === '/message/sendText/jengaops-main') {
        const { number } = JSON.parse(body);
        if (number === '254700000000') { res.statusCode = 400; return res.end('{"response":{"message":[{"exists":false}]}}'); }
        res.statusCode = 201; return res.end('{"key":{"id":"3EB0ABC"}}');
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const evo = createEvolution({ baseUrl: `http://127.0.0.1:${server.address().port}/`, apiKey: 'k', instance: 'jengaops-main' });
  assert.equal(await evo.connectionState(), 'open');
  assert.deepEqual(await evo.sendText('254712345678', 'hi'), { ok: true, providerMessageId: '3EB0ABC', error: null });
  const bad = await evo.sendText('254700000000', 'hi');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Evolution 400/);
  assert.ok(seen.every((s) => s.apikey === 'k'));
  assert.deepEqual(JSON.parse(seen[1].body), { number: '254712345678', text: 'hi' });
  server.close();
  const down = createEvolution({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k', instance: 'x', timeoutMs: 2000 });
  assert.equal(await down.connectionState(), 'unreachable');
  assert.equal((await down.sendText('254712345678', 'x')).ok, false);
});
