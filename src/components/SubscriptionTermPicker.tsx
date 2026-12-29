import { Skeleton } from '@/components/ui/skeleton';
import { cn, formatKES } from '@/lib/utils';
import {
  PREPAY_DISCOUNT_PERCENT,
  SUBSCRIPTION_TERMS,
  TERM_LABEL,
  type SubscriptionMonths,
  type SubscriptionTier,
  subscriptionPrice,
} from '@/lib/pricing';

// 1 / 3 / 12 month choice, shared by CreateSiteWizard and
// PaySubscriptionDialog so the two can't drift. Per-term prices shown here
// are display hints from the pricing.ts mirror; the amount the contractor is
// actually asked to send comes from quote_subscription() (see QuoteAmount).
export function SubscriptionTermPicker({
  tier,
  value,
  onChange,
  multiSite = false,
}: {
  tier: SubscriptionTier;
  value: SubscriptionMonths;
  onChange: (months: SubscriptionMonths) => void;
  multiSite?: boolean;
}) {
  return (
    <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="How many months to pay for">
      {SUBSCRIPTION_TERMS.map((months) => {
        const discount = PREPAY_DISCOUNT_PERCENT[months];
        return (
          <button
            key={months}
            type="button"
            role="radio"
            aria-checked={value === months}
            onClick={() => onChange(months)}
            className={cn(
              'rounded-lg border-2 p-2 text-left transition-colors',
              value === months ? 'border-primary bg-primary/10' : 'border-border bg-secondary/30 hover:border-primary/50',
            )}
          >
            <span className="block text-sm font-medium text-foreground">{TERM_LABEL[months]}</span>
            <span className="block text-xs text-muted-foreground">{formatKES(subscriptionPrice(tier, months, multiSite))}</span>
            <span className={cn('block text-xs', discount ? 'text-success' : 'text-transparent')}>
              {discount ? `Save ${discount}%` : '-'}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// The authoritative amount, from the quote query. Skeleton while it loads.
export function QuoteAmount({ amount, isLoading }: { amount: number | undefined; isLoading: boolean }) {
  if (isLoading || amount === undefined) {
    return <Skeleton className="inline-block h-4 w-20 align-middle" />;
  }
  return <span className="font-medium">{formatKES(amount)}</span>;
}
