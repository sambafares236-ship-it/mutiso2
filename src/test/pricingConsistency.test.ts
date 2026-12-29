// Guards the subscription pricing against drift between the app
// (src/lib/pricing.ts) and the database, which records every amount
// (public.subscription_price() in the latest migration that defines it).
// They drifted once already: the app showed 3,000 / 6,000 while the database
// recorded 2,500 / 5,000.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MONTHLY_PRICE,
  MULTI_SITE_DISCOUNT_PERCENT,
  PREPAY_DISCOUNT_PERCENT,
  SUBSCRIPTION_TERMS,
  TRIAL_DAYS,
  subscriptionPrice,
  type SubscriptionMonths,
  type SubscriptionTier,
} from '@/lib/pricing';

const root = process.cwd();
const migrationsDir = join(root, 'supabase', 'migrations');
const TIERS: SubscriptionTier[] = ['field_ops', 'pro'];

// Body of the most recent `create [or replace] function public.<name>(` across
// all migrations, in filename (timestamp) order.
function latestFunctionBody(name: string): { file: string; body: string } {
  const header = new RegExp(`create (or replace )?function public\\.${name}\\(`, 'i');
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

function grid(price: (t: SubscriptionTier, m: SubscriptionMonths, multi: boolean) => number) {
  const out: Record<string, number> = {};
  for (const t of TIERS) for (const m of SUBSCRIPTION_TERMS) for (const multi of [false, true]) {
    out[`${t}/${m}/${multi ? 'multi' : 'single'}`] = price(t, m, multi);
  }
  return out;
}

// Re-implements the database formula from the constants written in the
// latest subscription_price() definition.
function dbPriceFunction() {
  const { file, body } = latestFunctionBody('subscription_price');
  const tier: Record<string, number> = {};
  for (const m of body.matchAll(/when '(\w+)' then (\d+)/g)) tier[m[1]] = Number(m[2]);
  const term: Record<number, number> = {};
  for (const m of body.matchAll(/when (\d+) then (\d+)/g)) term[Number(m[1])] = Number(m[2]);
  const multi = Number(body.match(/when p_multi_site then (\d+)/)?.[1]);
  const divisor = Number(body.match(/\/ (\d+)\.0/)?.[1]);
  const step = Number(body.match(/\) \* (\d+)\s*$/m)?.[1]);
  const price = (t: SubscriptionTier, m: SubscriptionMonths, isMulti: boolean) =>
    Math.round((tier[t] * m * term[m] * (isMulti ? multi : 100)) / divisor) * step;
  return { file, tier, term, multi, price };
}

describe('subscription pricing stays in sync', () => {
  it('the app uses the agreed 2026-12-29 price sheet', () => {
    expect(MONTHLY_PRICE).toEqual({ field_ops: 2500, pro: 5000 });
    expect(PREPAY_DISCOUNT_PERCENT).toEqual({ 1: 0, 3: 5, 12: 15 });
    expect(MULTI_SITE_DISCOUNT_PERCENT).toBe(10);
    expect(TRIAL_DAYS).toBe(14);
    expect(grid(subscriptionPrice)).toEqual({
      'field_ops/1/single': 2500, 'field_ops/1/multi': 2250,
      'field_ops/3/single': 7150, 'field_ops/3/multi': 6400,
      'field_ops/12/single': 25500, 'field_ops/12/multi': 22950,
      'pro/1/single': 5000, 'pro/1/multi': 4500,
      'pro/3/single': 14250, 'pro/3/multi': 12850,
      'pro/12/single': 51000, 'pro/12/multi': 45900,
    });
  });

  it('the latest database subscription_price() matches the app for every plan, term and discount', () => {
    const db = dbPriceFunction();
    expect(db.tier, `tier prices in ${db.file}`).toEqual(MONTHLY_PRICE);
    expect(grid(db.price), `prices in ${db.file}`).toEqual(grid(subscriptionPrice));
  });

  it.each(['create_site_with_manual_payment', 'request_manual_subscription_payment'])(
    'latest %s prices through subscription_price(), with no amounts of its own',
    (name) => {
      const { file, body } = latestFunctionBody(name);
      expect(body, file).toMatch(/public\.subscription_price\(/);
      expect(body, file).not.toMatch(/then \d{4,}/);
    },
  );

  it('the M-Pesa STK function asks the database for the price', () => {
    const src = readFileSync(join(root, 'supabase/functions/mpesa-stk-push/index.ts'), 'utf8');
    expect(src).toMatch(/rpc\('quote_subscription'/);
    expect(src).not.toMatch(/base:\s*\d+/);
  });

  it('the database trial length matches the app', () => {
    const { file, body } = latestFunctionBody('start_trial_site');
    expect(body, file).toContain(`interval '${TRIAL_DAYS} days'`);
  });

  it('approving a site gives no free assistant window (the assistant is Pro only)', () => {
    const { file, body } = latestFunctionBody('approve_site');
    expect(body, file).not.toMatch(/whatsapp_bot_free_until\s*=/);
  });

  it('the assistant is decided by the Pro tier alone', () => {
    const { file, body } = latestFunctionBody('site_whatsapp_bot_active');
    expect(body, file).toContain("subscription_tier = 'pro'");
    expect(body, file).not.toContain('whatsapp_bot_enabled');
    expect(body, file).not.toContain('whatsapp_bot_free_until');
  });
});
