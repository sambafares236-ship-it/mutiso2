# whatsapp-sender

Sends queued WhatsApp messages from the JengaOps outbox (`message_outbox`, see
`supabase/migrations/20261229110000_message_outbox.sql`) through Evolution API.
It runs on Railway next to Evolution API; nothing runs on the office PC.

```
Supabase (message_outbox) <-- send-messages edge function <-- this sender --> Evolution API --> WhatsApp
```

- Asks `send-messages` for one WhatsApp message at a time, sends it, and reports the result.
  Waits 3 to 6 seconds between messages. Claims nothing while WhatsApp is disconnected.
- Holds only `WHATSAPP_SENDER_SECRET`, never the Supabase service key.
- **No double sends:** each message Evolution accepts is written to `$STATE_DIR/sent-log.jsonl`
  (fsync'd) before it is reported. After a crash, the sender reports it again instead of
  re-sending it. If the outbox hands the message back, the sender reports it instead of sending.
  The only gap left is the few milliseconds between Evolution accepting and the log write.
- Heartbeat every minute with Evolution's connection state. `automation-health` emails the
  owner if it stops for 10 minutes, or if WhatsApp isn't `open`.
- All Evolution calls are in `src/evolution.mjs`, so Meta's Cloud API can replace that file later.
- WhatsApp goes to contractors only, and only after they opt in from Settings. The database
  enforces this; the sender just delivers what it is given.

## Railway setup

One Railway project with three services:

| Service | Source | Notes |
| --- | --- | --- |
| `Postgres` | Railway Postgres | Evolution's sessions and data |
| `evolution-api` | Docker image `evoapicloud/evolution-api:v2.3.7` | Pinned. `latest` is an unreleased build, and 2.4.0 release candidates need licence activation. Volume at `/evolution/instances`. No public domain except while scanning the QR code. |
| `whatsapp-sender` | This folder (`railway.json`, Dockerfile) | Volume at `/data`. Exactly 1 replica. |

`evolution-api` variables:

```
SERVER_URL=http://evolution-api.railway.internal:8080
AUTHENTICATION_API_KEY=<long random string>
DATABASE_PROVIDER=postgresql
DATABASE_CONNECTION_URI=${{Postgres.DATABASE_URL}}
DATABASE_CONNECTION_CLIENT_NAME=evolution
CACHE_REDIS_ENABLED=false
CACHE_LOCAL_ENABLED=true
DEL_INSTANCE=false
```

`whatsapp-sender` variables:

```
SEND_MESSAGES_URL=https://<project-ref>.supabase.co/functions/v1/send-messages
WHATSAPP_SENDER_SECRET=<same value as the send-messages function secret>
EVOLUTION_URL=http://evolution-api.railway.internal:8080
EVOLUTION_API_KEY=${{evolution-api.AUTHENTICATION_API_KEY}}
EVOLUTION_INSTANCE=jengaops-main
STATE_DIR=/data
```

### Linking the new SIM (owner)

1. Give `evolution-api` a temporary public domain in Railway.
2. Create the instance:
   `POST /instance/create` with header `apikey`, body
   `{"instanceName":"jengaops-main","integration":"WHATSAPP-BAILEYS","qrcode":true}`.
3. Open `GET /instance/connect/jengaops-main` (it returns the QR code) and scan it with
   WhatsApp on the new SIM's phone: Settings > Linked devices. Don't use 0700 920 985.
4. Check that `GET /instance/connectionState/jengaops-main` says `open`, then remove the public domain.

The session is kept in Postgres and the volume, so redeploys and restarts don't need a new scan.

## Tests

`npm test` (Node's built-in runner, no dependencies). See also `src/test/automationFunctions.test.ts`
in the app for the `send-messages` side.

Linking a number by QR code is against WhatsApp's terms, and the number can be blocked. Send
only to people who opted in, and no promotions.
