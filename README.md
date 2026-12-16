# JengaOps

**Construction site management for Kenyan contractors.** Run every site from one app: attendance, materials, safety, quality, payroll and budgets, with a WhatsApp assistant that answers questions about your site.

**Live:** [jengaops.vercel.app](https://jengaops.vercel.app)

---

## Who it's for

| Role | What they do in JengaOps |
|------|--------------------------|
| **Contractor / Owner** | Owns sites, assigns foremen, approves permits and variation orders, tracks budget vs. actual cost |
| **Foreman** | Runs one site day to day: attendance, deliveries, material usage, site diary, photos. Joins by invite link |
| **Super Admin** | Approves sites and manages subscriptions across the platform |

## Features

**Daily site operations**
- Worker register and daily attendance
- Material deliveries with receipt photos, usage logging and live inventory
- Site diary with photos and an aggregated site history feed
- Works offline: entries queue on the device and sync when the connection returns (installable PWA)

**Safety and compliance** (OSHA 2007, WIBA 2007, NEMA-oriented)
- Incident register with severe-incident alerts
- Toolbox talks, inspection checklists and permit-to-work
- Worker and equipment certification tracking with expiry warnings
- Visitor sign-in / sign-out log and waste disposal log

**Quality and progress**
- Defect / snag list with "fixed" photo verification
- Planning with a work breakdown structure, schedule baseline and Gantt chart
- Sequence-gated milestone sign-off with automatic status

**Money and contracts**
- Payroll computed from attendance (configurable cadence)
- Contract value, budget lines and actual cost tracking with budget overrun alerts
- Subcontractors with work orders, variation orders with an approval thread, petty cash
- Tools and heavy equipment checkout, return and maintenance history

**Subscriptions and billing**
- Tiered plans (Base / Pro) with an optional WhatsApp assistant add-on
- Payment-first onboarding: a site is created together with its payment, and goes live on admin approval
- M-Pesa STK Push payments via Supabase Edge Functions
- Database-enforced lockout when a subscription expires, plus renewal reminders

## WhatsApp assistant and automations (n8n)

JengaOps uses n8n workflows (exported in [`n8n/workflows`](n8n/workflows)) for:

- **WhatsApp chatbot (LLM agent with tool calling):** owners ask about attendance, deliveries, inventory, incidents, defects, progress, payroll, visitors, certifications, permits or budget, and get answers from live site data through a locked-down Postgres function (`bot_query_site_data`, callable only by the service role).
- **Notifications:** severe incident alerts, permit requests, variation orders, invite emails.
- **Digests:** weekly site digest, payroll reminders, certification/insurance expiry, tool maintenance, waste disposal, budget overrun alerts.

Database triggers call the n8n webhooks; secrets live in Supabase Vault.

## Tech stack

| Layer | Tools |
|-------|-------|
| Frontend | React 18, TypeScript (strict), Vite, Tailwind CSS, shadcn/ui (Radix), Framer Motion |
| Forms and data | React Hook Form + Zod, TanStack Query |
| Backend | Supabase: Postgres, Auth, Row Level Security, Storage, Edge Functions (Deno), Vault |
| Automation | n8n (hosted on Railway), WhatsApp via Evolution API |
| Payments | M-Pesa Daraja (STK Push + callback) |
| Offline | vite-plugin-pwa, IndexedDB queue (idb-keyval) |
| Testing | Vitest, React Testing Library, jsdom |
| Hosting | Vercel |

## Architecture highlights

- **Multi-tenant by design:** every table is protected by Row Level Security; contractors only ever see their own sites, and foremen only their assigned site.
- **85 versioned SQL migrations** under [`supabase/migrations`](supabase/migrations): schema, RLS policies, RPCs and triggers are all in version control.
- **Feature gating in the database:** Pro-tier features and subscription expiry are enforced by RLS policies and RPCs, not just hidden in the UI.
- **Strict builds:** `npm run build` runs `tsc -b` first, so type errors fail the build.

## Getting started

```bash
git clone https://github.com/sambafares236-ship-it/mutiso2.git
cd mutiso2
npm install
```

Create a `.env` file:

```
VITE_SUPABASE_URL=your-supabase-project-url
VITE_SUPABASE_ANON_KEY=your-supabase-anon-key
```

Apply the database schema and run the app:

```bash
supabase link --project-ref <your-project-ref>
supabase db push
npm run dev
```

| Command | What it does |
|---------|--------------|
| `npm run dev` | Start the dev server |
| `npm run build` | Type-check and build for production |
| `npm test` | Run the Vitest test suite |
| `npm run lint` | Lint the codebase |

## Author

Built by **Fares Samba**, [Jenga Technologies](https://github.com/sambafares236-ship-it), Nairobi, Kenya.
