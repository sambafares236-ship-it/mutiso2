// Subscription pricing for the frontend (plan picker, pay dialog, landing
// page). Decided 2026-12-29, no VAT:
//   Field Ops & Safety KES 2,500 and Pro KES 5,000 per site per month, with
//   the WhatsApp assistant included in Pro. Prepay 3 months for 5% off or 12
//   months for 15% off. 10% off a site once its owner has 2 other active paid
//   sites. Free 14-day Pro trial.
//
// The database is the source of truth: public.subscription_price() in
// 20261229090000_pricing_model.sql computes every amount that gets recorded,
// and the app shows amounts from quote_subscription(). This file mirrors that
// function for static display (the landing page) and
// src/test/pricingConsistency.test.ts fails if the two disagree.
export type SubscriptionTier = 'field_ops' | 'pro';
export type SubscriptionMonths = 1 | 3 | 12;

export const MONTHLY_PRICE: Record<SubscriptionTier, number> = {
  field_ops: 2500,
  pro: 5000,
};

export const SUBSCRIPTION_TERMS: SubscriptionMonths[] = [1, 3, 12];

export const PREPAY_DISCOUNT_PERCENT: Record<SubscriptionMonths, number> = {
  1: 0,
  3: 5,
  12: 15,
};

export const MULTI_SITE_DISCOUNT_PERCENT = 10;
// The discount applies to a site when its owner already has this many other
// active, paid (non-trial) sites - i.e. from the 3rd site on.
export const MULTI_SITE_OTHER_SITES = 2;

export const TRIAL_DAYS = 14;

export const TIER_LABEL: Record<SubscriptionTier, string> = {
  field_ops: 'Field Ops & Safety',
  pro: 'Pro',
};

export const TERM_LABEL: Record<SubscriptionMonths, string> = {
  1: '1 month',
  3: '3 months',
  12: '12 months',
};

// Same formula as subscription_price(): monthly x months, less the prepay
// discount, less the multi-site discount, rounded to the nearest KES 50
// (halves up). Integer maths so 7,500 x 95% doesn't become 7,124.999...
export function subscriptionPrice(tier: SubscriptionTier, months: SubscriptionMonths, multiSite = false): number {
  const numerator =
    MONTHLY_PRICE[tier] *
    months *
    (100 - PREPAY_DISCOUNT_PERCENT[months]) *
    (100 - (multiSite ? MULTI_SITE_DISCOUNT_PERCENT : 0));
  return Math.round(numerator / 500000) * 50;
}
