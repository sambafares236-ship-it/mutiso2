// The sender loop: one message at a time, 3-6 seconds apart, only while
// WhatsApp is connected, plus a heartbeat every minute.

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

export function createSender({ outbox, provider, sentLog, log = console, minGapMs = 3000, maxGapMs = 6000, pollMs = 5000, heartbeatMs = 60000, random = Math.random }) {
  let lastState = 'unknown';
  let sentCount = 0;
  let failedCount = 0;
  const gap = () => minGapMs + Math.floor(random() * (maxGapMs - minGapMs + 1));

  // Report anything we sent but never managed to report (e.g. crashed in between).
  async function flushUnreported() {
    for (const e of sentLog.unreported()) {
      try {
        await outbox.report(e.id, true, { providerMessageId: e.providerMessageId });
        sentLog.recordReported(e.id);
        log.info?.(`re-reported ${e.id} as sent (not sent again)`);
      } catch (err) {
        log.warn?.(`could not re-report ${e.id}: ${err.message}`);
      }
    }
  }

  // Handles at most one message. Returns 'idle', 'not_connected', 'sent', 'failed' or 'already_sent'.
  async function tick() {
    await flushUnreported();
    lastState = await provider.connectionState();
    // Don't claim while disconnected: claiming counts as an attempt.
    if (lastState !== 'open') return 'not_connected';

    const [m] = await outbox.claim(1);
    if (!m) return 'idle';

    const previous = sentLog.get(m.id);
    if (previous) {
      await outbox.report(m.id, true, { providerMessageId: previous.providerMessageId });
      sentLog.recordReported(m.id);
      return 'already_sent';
    }

    const result = await provider.sendText(m.recipient_phone, m.body);
    if (result.ok) {
      sentLog.recordSent(m.id, result.providerMessageId); // on disk before reporting
      sentCount++;
      try {
        await outbox.report(m.id, true, { providerMessageId: result.providerMessageId });
        sentLog.recordReported(m.id);
      } catch (err) {
        log.warn?.(`sent ${m.id} but could not report yet: ${err.message}`);
      }
      return 'sent';
    }
    failedCount++;
    await outbox.report(m.id, false, { error: result.error });
    return 'failed';
  }

  async function heartbeat() {
    try {
      const state = await provider.connectionState();
      lastState = state;
      await outbox.heartbeat(state, { evolution: state, sent_since_start: sentCount, failed_since_start: failedCount, unreported: sentLog.unreported().length });
    } catch (err) {
      log.warn?.(`heartbeat failed: ${err.message}`);
    }
  }

  async function run(signal) {
    let nextHeartbeat = 0;
    while (!signal?.aborted) {
      if (Date.now() >= nextHeartbeat) {
        await heartbeat();
        nextHeartbeat = Date.now() + heartbeatMs;
      }
      let outcome;
      try {
        outcome = await tick();
      } catch (err) {
        log.warn?.(`tick failed: ${err.message}`);
        outcome = 'error';
      }
      await sleep(outcome === 'sent' || outcome === 'failed' || outcome === 'already_sent' ? gap() : pollMs, signal);
    }
  }

  return { tick, heartbeat, run, flushUnreported, gap, get state() { return lastState; } };
}
