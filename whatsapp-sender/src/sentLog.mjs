// The double-send guard. A message is written here, and flushed to disk,
// the moment Evolution accepts it, before the result is reported. After a
// crash or restart:
//   * anything sent but not yet reported is reported again, not re-sent;
//   * if the outbox hands back a message we already sent (its lock ran out
//     before we reported), we report it instead of sending it again.
// On Railway, STATE_DIR is a mounted volume so this survives redeploys.
import { mkdirSync, openSync, readFileSync, writeSync, fsyncSync, closeSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export function openSentLog(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'sent-log.jsonl');
  const entries = new Map(); // id -> { providerMessageId, reported }
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === 'sent') entries.set(e.id, { providerMessageId: e.providerMessageId ?? null, reported: false });
        if (e.type === 'reported' && entries.has(e.id)) entries.get(e.id).reported = true;
      } catch {
        // A torn last line from a crash mid-write: ignore it.
      }
    }
  }
  const append = (record) => {
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, JSON.stringify({ ...record, at: new Date().toISOString() }) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  return {
    get: (id) => entries.get(id),
    unreported: () => [...entries].filter(([, e]) => !e.reported).map(([id, e]) => ({ id, ...e })),
    recordSent(id, providerMessageId) {
      append({ type: 'sent', id, providerMessageId });
      entries.set(id, { providerMessageId, reported: false });
    },
    recordReported(id) {
      append({ type: 'reported', id });
      const e = entries.get(id);
      if (e) e.reported = true;
    },
  };
}
