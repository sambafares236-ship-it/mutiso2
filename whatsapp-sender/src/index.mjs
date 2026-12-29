// Entry point. Configuration comes from environment variables (whatsapp-local/.env).
import { createEvolution } from './evolution.mjs';
import { createOutbox } from './outbox.mjs';
import { openSentLog } from './sentLog.mjs';
import { createSender } from './sender.mjs';
import { createBotClient, createInboundHandler, createLidResolver, startInboundServer } from './inbound.mjs';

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

// Inbound messages for the WhatsApp assistant (whatsapp-bot edge function).
// Off unless INBOUND_TOKEN is set; the bot URL defaults to send-messages' sibling.
let inbound = null;
if (process.env.INBOUND_TOKEN) {
  if (process.env.INBOUND_TOKEN.length < 24) {
    console.error('INBOUND_TOKEN must be at least 24 characters');
    process.exit(1);
  }
  const botUrl = process.env.WHATSAPP_BOT_URL || process.env.SEND_MESSAGES_URL.replace(/\/send-messages\/?$/, '/whatsapp-bot');
  const onMessage = createInboundHandler({
    askBot: createBotClient({ url: botUrl, secret: process.env.WHATSAPP_SENDER_SECRET }),
    provider,
  });
  const resolveLid = createLidResolver(process.env.LID_MAP_DIR || '/wa-session');
  inbound = startInboundServer({ port: Number(process.env.INBOUND_PORT || 3000), token: process.env.INBOUND_TOKEN, onMessage, resolveLid });
  console.log(`inbound assistant on: ${botUrl}`);
}

console.log(`whatsapp-sender started (instance ${process.env.EVOLUTION_INSTANCE || 'jengaops-main'})`);
await sender.run(controller.signal);
inbound?.close();
console.log('whatsapp-sender stopped');
