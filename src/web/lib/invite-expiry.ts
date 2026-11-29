// When an invite link stops working. The token is `<base64url claims>.<signature>`; its claims carry `exp` (ms since the epoch).
// The page only reads the date to show it: the collector is the one that decides.

/** The expiry of an invite token in ms since the epoch, or null when the token has no readable expiry. */
export function inviteExpiresAtMs(token: string | undefined): number | null {
  if (!token) return null;
  const payload = token.split(".")[0];
  if (!payload) return null;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))) as { exp?: unknown };
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp : null;
  } catch {
    return null;
  }
}

/** "Mon, 7 Dec, 14:30" in the language of the page (`Intl` decides the form). */
export function formatInviteExpiry(expiresAtMs: number, lang: string): string {
  return new Date(expiresAtMs).toLocaleString(lang, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
