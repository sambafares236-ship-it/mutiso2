// Talks to the send-messages edge function with the sender's own secret.
// This service never holds the Supabase service key.

export function createOutbox({ url, secret, fetchImpl = fetch, timeoutMs = 20000 }) {
  const call = async (body) => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sender-secret': secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`send-messages ${body.action} -> ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  };
  return {
    claim: async (limit = 1) => (await call({ action: 'claim', limit })).messages ?? [],
    report: async (id, success, { providerMessageId = null, error = null } = {}) =>
      (await call({ action: 'report', id, success, provider_message_id: providerMessageId, error })).result,
    heartbeat: (status, details) => call({ action: 'heartbeat', status, details }),
  };
}
