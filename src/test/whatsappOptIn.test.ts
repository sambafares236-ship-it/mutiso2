import { describe, expect, it } from 'vitest';
import { isWhatsAppOptedIn } from '@/lib/whatsappOptIn';

// Must agree with public.whatsapp_opted_in() in 20261229110000_message_outbox.sql.
describe('isWhatsAppOptedIn', () => {
  it('is off until the person opts in', () => {
    expect(isWhatsAppOptedIn(null)).toBe(false);
    expect(isWhatsAppOptedIn({ whatsapp_opted_in_at: null, whatsapp_opted_out_at: null })).toBe(false);
    expect(isWhatsAppOptedIn({ whatsapp_opted_in_at: null, whatsapp_opted_out_at: '2026-12-01T00:00:00Z' })).toBe(false);
  });

  it('the later of opt-in and opt-out wins', () => {
    expect(isWhatsAppOptedIn({ whatsapp_opted_in_at: '2026-12-01T00:00:00Z', whatsapp_opted_out_at: null })).toBe(true);
    expect(isWhatsAppOptedIn({ whatsapp_opted_in_at: '2026-12-01T00:00:00Z', whatsapp_opted_out_at: '2026-12-02T00:00:00Z' })).toBe(false);
    expect(isWhatsAppOptedIn({ whatsapp_opted_in_at: '2026-12-03T00:00:00Z', whatsapp_opted_out_at: '2026-12-02T00:00:00Z' })).toBe(true);
  });
});
