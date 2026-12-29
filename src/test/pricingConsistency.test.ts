// Guards against the three copies of the subscription prices drifting apart:
// the app (src/lib/pricing.ts), the M-Pesa STK function (its own copy, since a
// Deno Edge Function can't import from src/lib), and the latest definition of
// each database function that computes the manual-payment amount. They did
// drift once (app/STK at 3000/6000 while the database said 2500/5000).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TIER_PRICING } from '@/lib/pricing';

type Prices = Record<string, { base: number; withBot: number }>;

const root = process.cwd();
const migrationsDir = join(root, 'supabase', 'migrations');

const PRICED_DB_FUNCTIONS = [
  'create_site_with_manual_payment',
  'request_manual_subscription_payment',
];

function stkPrices(): Prices {
  const src = readFileSync(join(root, 'supabase/functions/mpesa-stk-push/index.ts'), 'utf8');
  const prices: Prices = {};
  for (const m of src.matchAll(/(\w+):\s*\{\s*base:\s*(\d+),\s*withBot:\s*(\d+)\s*\}/g)) {
    prices[m[1]] = { base: Number(m[2]), withBot: Number(m[3]) };
  }
  return prices;
}

// Body of the most recent `create or replace function public.<name>(` across
// all migrations, in filename (timestamp) order.
function latestFunctionBody(name: string): { file: string; body: string } {
  const header = new RegExp(`create or replace function public\\.${name}\\(`, 'i');
  let latest: { file: string; body: string } | undefined;
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    const start = sql.search(header);
    if (start === -1) continue;
    const rest = sql.slice(start);
    const end = rest.search(/\n\$\$;/);
    latest = { file, body: end === -1 ? rest : rest.slice(0, end) };
  }
  if (!latest) throw new Error(`No migration defines public.${name}`);
  return latest;
}

function dbPrices(body: string): Prices {
  const prices: Prices = {};
  for (const m of body.matchAll(/when\s+\w+\s*=\s*'(\w+)'(\s+and\s+p_includes_bot)?\s+then\s+(\d+)/gi)) {
    const tier = m[1];
    prices[tier] ??= { base: NaN, withBot: NaN };
    prices[tier][m[2] ? 'withBot' : 'base'] = Number(m[3]);
  }
  return prices;
}

describe('subscription pricing stays in sync', () => {
  it('uses the agreed prices in the app', () => {
    expect(TIER_PRICING).toEqual({
      field_ops: { base: 2500, withBot: 4000 },
      pro: { base: 5000, withBot: 7000 },
    });
  });

  it('M-Pesa STK function matches the app', () => {
    expect(stkPrices()).toEqual(TIER_PRICING);
  });

  it.each(PRICED_DB_FUNCTIONS)('latest database %s matches the app', (name) => {
    const { file, body } = latestFunctionBody(name);
    expect(dbPrices(body), `prices in ${file}`).toEqual(TIER_PRICING);
  });
});
