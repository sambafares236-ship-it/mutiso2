export interface WhatsAppConsent {
  whatsapp_opted_in_at: string | null;
  whatsapp_opted_out_at: string | null;
}

/**
 * Mirrors public.whatsapp_opted_in(): opted in, and no opt-out since.
 * Only contractors (and admins) can opt in; foremen never get WhatsApp.
 */
export function isWhatsAppOptedIn(
  profile: WhatsAppConsent | null | undefined,
): boolean {
  if (!profile?.whatsapp_opted_in_at) return false;
  if (!profile.whatsapp_opted_out_at) return true;
  return new Date(profile.whatsapp_opted_out_at).getTime() < new Date(profile.whatsapp_opted_in_at).getTime();
}
