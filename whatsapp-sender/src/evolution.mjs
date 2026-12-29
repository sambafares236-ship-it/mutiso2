// Every Evolution API call lives here, so another provider (Meta's Cloud
// API) can replace this file without touching the sender loop.
//
// Evolution API v2: header `apikey`, instance-scoped endpoints.

export function createEvolution({ baseUrl, apiKey, instance, fetchImpl = fetch, timeoutMs = 20000 }) {
  const base = baseUrl.replace(/\/+$/, '');
  const request = async (method, path, body) => {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { apikey: apiKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok, status: res.status, json, text };
  };

  return {
    // 'open' when WhatsApp is connected; 'connecting' / 'close' otherwise.
    async connectionState() {
      try {
        const r = await request('GET', `/instance/connectionState/${encodeURIComponent(instance)}`);
        if (!r.ok) return r.status === 404 ? 'no_instance' : 'error';
        return r.json?.instance?.state ?? r.json?.state ?? 'unknown';
      } catch {
        return 'unreachable';
      }
    },

    // Resolves { ok, providerMessageId, error }. Never throws.
    async sendText(phone, text) {
      try {
        const r = await request('POST', `/message/sendText/${encodeURIComponent(instance)}`, { number: phone, text });
        if (r.ok) return { ok: true, providerMessageId: r.json?.key?.id ?? null, error: null };
        return { ok: false, providerMessageId: null, error: `Evolution ${r.status}: ${r.text.slice(0, 300)}` };
      } catch (e) {
        return { ok: false, providerMessageId: null, error: `Evolution request failed: ${e?.message ?? e}` };
      }
    },
  };
}
