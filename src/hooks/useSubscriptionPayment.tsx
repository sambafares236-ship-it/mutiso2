import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';

export type SubscriptionPaymentStatus = 'pending' | 'completed' | 'failed';

export interface SubscriptionPayment {
  id: string;
  site_id: string;
  amount: number;
  includes_bot: boolean;
  months: number;
  multi_site_discount: boolean;
  status: SubscriptionPaymentStatus;
  checkout_request_id: string;
  mpesa_receipt_number: string | null;
  payment_method: 'mpesa_stk' | 'manual';
  phone_number: string;
  initiated_at: string;
  completed_at: string | null;
}

export interface PendingManualPayment extends SubscriptionPayment {
  site_name: string;
}

// Passive expiry checks, same pattern as isExpiringSoon() in
// useCertifications.tsx - computed client-side, no DB trigger/cron. Used to
// decide when the Billing view's reminder banner shows (only inside the
// 5-day window, or once already expired) so a healthy subscription stays
// visually quiet.
export function isSubscriptionExpiringSoon(subscriptionEnd: string | null, thresholdDays = 5): boolean {
  if (!subscriptionEnd) return false;
  const end = new Date(subscriptionEnd);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.ceil((end.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
  return diffDays <= thresholdDays;
}

export function isSubscriptionExpired(subscriptionEnd: string | null): boolean {
  if (!subscriptionEnd) return false;
  const end = new Date(subscriptionEnd);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return end < today;
}

export type SubscriptionMonths = 1 | 3 | 12;

// The exact amount the database will record for this purchase - same
// calculation as the payment functions (subscription_price() plus the
// multi-site check), so what the contractor is told to send is what gets
// recorded. Pass siteId for a renewal, tier for a new site.
export function useSubscriptionQuote({
  months,
  siteId,
  tier,
}: {
  months: SubscriptionMonths;
  siteId?: string;
  tier?: 'field_ops' | 'pro';
}) {
  return useQuery({
    queryKey: ['subscriptionQuote', months, siteId ?? null, tier ?? null],
    queryFn: async (): Promise<{ amount: number; multi_site_discount: boolean }> => {
      const { data, error } = await supabase
        .rpc('quote_subscription', {
          p_months: months,
          p_site_id: siteId,
          p_subscription_tier: tier,
        })
        .single();
      if (error) throw error;
      const row = data as { amount: number | string; multi_site_discount: boolean };
      return { amount: Number(row.amount), multi_site_discount: row.multi_site_discount };
    },
    enabled: !!siteId || !!tier,
  });
}

// Creates a site and its first (manual) subscription payment atomically via
// create_site_with_manual_payment() - the site row cannot exist without a
// payment record alongside it. STK mode is dormant (PAYMENT_MODE ===
// 'manual' in src/lib/payment.ts) so only the manual path is wired up here.
export function useCreateSiteWithManualPayment() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      site_name,
      location,
      subscription_tier,
      months,
      mpesa_receipt_number,
    }: {
      site_name: string;
      location?: string;
      subscription_tier: 'field_ops' | 'pro';
      months: SubscriptionMonths;
      mpesa_receipt_number?: string;
    }): Promise<{ site_id: string; payment_id: string }> => {
      const { data, error } = await supabase
        .rpc('create_site_with_manual_payment', {
          p_site_name: site_name,
          p_location: location || undefined,
          p_subscription_tier: subscription_tier,
          p_mpesa_receipt_number: mpesa_receipt_number || undefined,
          p_months: months,
        })
        .single();
      if (error) throw error;
      return data as { site_id: string; payment_id: string };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['adminSites'] });
    },
  });
}

// Starts the one free trial a contractor gets: a full Pro site (WhatsApp
// assistant included), active immediately for 14 days with no payment row
// at all (see start_trial_site() in 20261229090000_pricing_model.sql).
// Offered on CreateSiteWizard's plan step. Eligibility lives on the profile
// rather than being inferred from their sites, so deleting a trial site
// doesn't hand out a second trial.
export function useStartTrialSite() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      site_name,
      location,
    }: {
      site_name: string;
      location?: string;
    }): Promise<string> => {
      const { data, error } = await supabase.rpc('start_trial_site', {
        p_site_name: site_name,
        p_location: location || undefined,
      });
      if (error) throw error;
      return data as string;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['adminSites'] });
      // trial_used_at just changed, so anything gating on eligibility must refetch.
      queryClient.invalidateQueries({ queryKey: ['profile'] });
    },
  });
}

// Full payment history for one site - powers the Billing view. Same RLS
// policy as useSubscriptionPaymentStatus/usePendingManualPayments
// ("Site owner can view their subscription payments"), now routed through
// is_site_owner() rather than owns_site() so this keeps working even for an
// expired site's owner trying to see what they've paid so far.
export function useSitePaymentHistory(siteId: string | undefined) {
  return useQuery({
    queryKey: ['sitePaymentHistory', siteId],
    queryFn: async (): Promise<SubscriptionPayment[]> => {
      if (!siteId) return [];
      const { data, error } = await supabase
        .from('subscription_payment')
        .select('*')
        .eq('site_id', siteId)
        .order('initiated_at', { ascending: false });
      if (error) throw error;
      return (data ?? []) as SubscriptionPayment[];
    },
    enabled: !!siteId,
  });
}

// Kicks off an STK Push via the mpesa-stk-push Edge Function. The function
// itself resolves the amount (quote_subscription(): the site's tier, the
// months bought and the multi-site check) and phone number (the caller's own
// profile) server-side.
export function useInitiateSubscriptionPayment() {
  return useMutation({
    mutationFn: async ({
      site_id,
      months,
    }: {
      site_id: string;
      months: SubscriptionMonths;
    }): Promise<{ checkout_request_id: string }> => {
      const { data, error } = await supabase.functions.invoke('mpesa-stk-push', {
        body: { site_id, months },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data;
    },
  });
}

// Polls subscription_payment for the row initiated above - there is no
// realtime subscription here since this is a short-lived, one-shot status
// check (the user is staring at a "check your phone" dialog for at most a
// couple of minutes), not an ongoing data feed.
export function useSubscriptionPaymentStatus(checkoutRequestId: string | null) {
  return useQuery({
    queryKey: ['subscriptionPaymentStatus', checkoutRequestId],
    queryFn: async (): Promise<SubscriptionPayment | null> => {
      if (!checkoutRequestId) return null;
      const { data, error } = await supabase
        .from('subscription_payment')
        .select('*')
        .eq('checkout_request_id', checkoutRequestId)
        .maybeSingle();
      if (error) throw error;
      return data as SubscriptionPayment | null;
    },
    enabled: !!checkoutRequestId,
    refetchInterval: (query) => (query.state.data?.status === 'pending' ? 3000 : false),
  });
}

export function useInvalidateSitesAfterPayment() {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ['adminSites'] });
    queryClient.invalidateQueries({ queryKey: ['pendingSites'] });
    queryClient.invalidateQueries({ queryKey: ['pendingManualPayments'] });
    queryClient.invalidateQueries({ queryKey: ['revenueSummary'] });
    queryClient.invalidateQueries({ queryKey: ['clientRoster'] });
  };
}

// Self-reports a manual M-Pesa payment as pending - does NOT extend the
// subscription itself. Only a Super Admin confirming it (below) does that.
export function useRequestManualPayment() {
  return useMutation({
    mutationFn: async ({
      site_id,
      months,
      mpesa_receipt_number,
    }: {
      site_id: string;
      months: SubscriptionMonths;
      mpesa_receipt_number?: string;
    }): Promise<string> => {
      const { data, error } = await supabase.rpc('request_manual_subscription_payment', {
        p_site_id: site_id,
        p_mpesa_receipt_number: mpesa_receipt_number || undefined,
        p_months: months,
      });
      if (error) throw error;
      return data as string;
    },
  });
}

export function usePendingManualPayments() {
  return useQuery({
    queryKey: ['pendingManualPayments'],
    queryFn: async (): Promise<PendingManualPayment[]> => {
      const { data, error } = await supabase
        .from('subscription_payment')
        .select('*, sites(site_name)')
        .eq('payment_method', 'manual')
        .eq('status', 'pending')
        .order('initiated_at', { ascending: true });
      if (error) throw error;
      return (data ?? []).map((row) => {
        const { sites, ...rest } = row as typeof row & { sites: { site_name: string } | null };
        return { ...rest, site_name: sites?.site_name ?? 'Unknown site' } as PendingManualPayment;
      });
    },
  });
}

export interface CompletedPayment extends SubscriptionPayment {
  site_name: string;
}

// All-time completed payments across every client (super admin only - RLS
// restricts this table to a site's own owner or an admin/super_admin role).
// Total revenue is derived client-side from the same list rather than a
// separate aggregate query, since the transaction list is already needed for
// display and the row count here is not large enough to warrant a
// server-side sum.
export function useRevenueSummary() {
  return useQuery({
    queryKey: ['revenueSummary'],
    queryFn: async (): Promise<{ total: number; payments: CompletedPayment[] }> => {
      const { data, error } = await supabase
        .from('subscription_payment')
        .select('*, sites(site_name)')
        .eq('status', 'completed')
        .order('completed_at', { ascending: false });
      if (error) throw error;
      const payments = (data ?? []).map((row) => {
        const { sites, ...rest } = row as typeof row & { sites: { site_name: string } | null };
        return { ...rest, site_name: sites?.site_name ?? 'Unknown site' } as CompletedPayment;
      });
      const total = payments.reduce((sum, p) => sum + p.amount, 0);
      return { total, payments };
    },
  });
}

export function useConfirmManualPayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ payment_id, mpesa_receipt_number }: { payment_id: string; mpesa_receipt_number?: string }) => {
      const { error } = await supabase.rpc('confirm_manual_subscription_payment', {
        p_payment_id: payment_id,
        p_mpesa_receipt_number: mpesa_receipt_number || undefined,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['pendingManualPayments'] });
      queryClient.invalidateQueries({ queryKey: ['adminSites'] });
      queryClient.invalidateQueries({ queryKey: ['pendingSites'] });
      queryClient.invalidateQueries({ queryKey: ['revenueSummary'] });
      queryClient.invalidateQueries({ queryKey: ['clientRoster'] });
    },
  });
}
