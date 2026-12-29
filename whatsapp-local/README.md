# WhatsApp on the office PC

Runs JengaOps' WhatsApp sending on this PC in Docker (handover Part 3).

| Container | What it does |
|---|---|
| `evolution-api` | WhatsApp Web bridge (Evolution API v2.3.7, pinned). Instance `jengaops-main`. Listens on `127.0.0.1:8080` only. |
| `evolution-db` | Postgres that keeps Evolution's WhatsApp session. |
| `sender` | `../whatsapp-sender`. Every few seconds it asks Supabase's `send-messages` function for queued WhatsApp messages, sends them one at a time (3–6 s apart) and reports the result. It sends a heartbeat every minute. |

Nothing listens on the internet: every connection starts from this PC, so no ngrok is needed. The PC holds only `WHATSAPP_SENDER_SECRET`, never the Supabase service key.

Leave the old `mutiso-test5` instance and the n8n workflows alone. They run elsewhere and still send messages.

## First-time setup

1. Docker Desktop → Settings → General → tick **Start Docker Desktop when you sign in to your computer**.
2. Windows → Settings → Power → set **Sleep** to **Never** when plugged in.
3. Copy `.env.example` to `.env` and fill it in. `WHATSAPP_SENDER_SECRET` must equal the function secret of the same name on the Supabase project in `SEND_MESSAGES_URL`.
4. In this folder: `docker compose up -d --build`
5. Create the instance (once):
   `curl -X POST -H "apikey: <EVOLUTION_API_KEY>" -H "Content-Type: application/json" -d "{\"instanceName\":\"jengaops-main\",\"integration\":\"WHATSAPP-BAILEYS\",\"qrcode\":true}" http://127.0.0.1:8080/instance/create`
6. Link the phone: open http://127.0.0.1:8080/manager, log in with `EVOLUTION_API_KEY`, open `jengaops-main`, show the QR code. On the **new JengaOps SIM's** phone (never 0700 920 985): WhatsApp → Linked devices → Link a device → scan.
7. Check: `curl -H "apikey: <EVOLUTION_API_KEY>" http://127.0.0.1:8080/instance/connectionState/jengaops-main` should say `"state":"open"`.

The containers restart themselves (`restart: unless-stopped`) when Docker starts, so after a reboot there is nothing to do.

## Day to day

- Status: `docker compose ps`
- Sender log: `docker compose logs -f sender`
- Restart: `docker compose restart`
- Update the sender after a code change: `docker compose up -d --build sender`

If the phone is logged out, the sender stops claiming messages (they stay queued, and expire after 24 hours) and its heartbeat shows the state. The `automation-health` check emails the owner when the sender goes quiet for 10 minutes or WhatsApp stays disconnected.

## Data

Named Docker volumes, kept across restarts and rebuilds:

- `evolution-instances` and `evolution-db`: the WhatsApp session. Deleting them means scanning the QR code again.
- `sender-state`: `sent-log.jsonl`, which stops a message being sent twice if the sender stops between sending and reporting.

`docker compose down` keeps them. `docker compose down -v` deletes them.
