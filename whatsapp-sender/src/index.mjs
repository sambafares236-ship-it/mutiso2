// Entry point. Configuration comes from environment variables (Railway service variables).
import { createEvolution } from './evolution.mjs';
import { createOutbox } from './outbox.mjs';
import { openSentLog } from './sentLog.mjs';
import { createSender } from './sender.mjs';

const required = ['SEND_MESSAGES_URL', 'WHATSAPP_SENDER_SECRET', 'EVOLUTION_URL', 'EVOLUTION_API_KEY'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const provider = createEvolution({
  baseUrl: process.env.EVOLUTION_URL,
  apiKey: process.env.EVOLUTION_API_KEY,
  instance: process.env.EVOLUTION_INSTANCE || 'jengaops-main',
});
const outbox = createOutbox({ url: process.env.SEND_MESSAGES_URL, secret: process.env.WHATSAPP_SENDER_SECRET });
const sentLog = openSentLog(process.env.STATE_DIR || './state');
const sender = createSender({ outbox, provider, sentLog });

const controller = new AbortController();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => controller.abort());

console.log(`whatsapp-sender started (instance ${process.env.EVOLUTION_INSTANCE || 'jengaops-main'})`);
await sender.run(controller.signal);
console.log('whatsapp-sender stopped');
