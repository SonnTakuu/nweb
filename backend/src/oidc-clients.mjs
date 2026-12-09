// NWEB_OIDC_CLIENTS 的解析（config.mjs 用；见 oidc-provider.mjs）。
export function parseOidcClients(raw) {
  if (!raw) return [];
  return String(raw).split(';').map((s) => s.trim()).filter(Boolean).map((line) => {
    const [clientId, name, uris, secret] = line.split('|');
    return { clientId: clientId.trim(), name: (name || clientId).trim(), redirectUris: String(uris || '').split(',').map((u) => u.trim()).filter(Boolean), secret: secret?.trim() || null, firstParty: true };
  });
}
