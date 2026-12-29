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
- Two plans, billed per site for 1, 3 or 12 months with prepay and multi-site discounts (see Pricing below), plus a free 14-day Pro trial
- Payment-first onboarding: a site is created together with its payment, and goes live once an admin confirms the payment and approves the site
- M-Pesa payments: contractors send the amount by M-Pesa and report it in the app, and a super admin confirms it
- Database-enforced lockout when a subscription expires, plus renewal reminders

## Pricing

Per site, per month, in KES. No VAT.

| Plan | Monthly | 3 months (save 5%) | 12 months (save 15%) | Includes |
|------|---------|--------------------|----------------------|----------|
| **Field Ops & Safety** | 2,500 | 7,150 | 25,500 | Attendance, materials, diary, photos; incidents, toolbox talks, inspections, permits; tool checkout and return; real-time severe-incident WhatsApp/email alerts |
| **Pro** | 5,000 | 14,250 | 51,000 | Everything in Field Ops & Safety, plus defects, milestones, schedule/Gantt, budget, payroll, variation orders, subcontractors, heavy plant, weekly and monthly email digests, and the **WhatsApp assistant** |
| Free trial | 0 for 14 days | | | Full Pro on one site, no payment upfront, one per contractor |

- **Multi-site discount:** 10% off a site when its owner already has 2 other active, paid sites (so from the 3rd site on), on any term. For example Pro for 12 months on a 3rd site is 45,900.
- **Rounding:** monthly price x months, less the prepay discount, less the multi-site discount, rounded to the nearest KES 50.
- **WhatsApp assistant:** included in Pro and the trial, not sold separately. Field Ops sites that paid for the old add-on keep it until their next renewal.
- **Where prices live:** the database is the source of truth: `subscription_price()` and `quote_subscription()` in `supabase/migrations/20261229090000_pricing_model.sql`. The app shows quotes from the database and mirrors the formula in `src/lib/pricing.ts` for the landing page; `src/test/pricingConsistency.test.ts` fails if they disagree. The M-Pesa STK function has no prices of its own.
- **Payment mode:** `src/lib/payment.ts` sets `PAYMENT_MODE = 'manual'`. Automated M-Pesa STK Push (Daraja) is built but switched off until production Daraja credentials are in place.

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
| Payments | M-Pesa: manual Send Money with admin confirmation (live); Daraja STK Push + callback (built, switched off) |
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
