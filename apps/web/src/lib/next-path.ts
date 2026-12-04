/**
 * Post-sign-in `next` handling on the web side. The API sanitizes `next` again (allow-listed
 * prefixes); here we only make sure we never forward anything but a same-site relative path.
 */

const MAX_LENGTH = 512;
const BASE = "http://next.invalid";

/** Pages that make no sense as a post-sign-in target (would loop back into sign-in). */
const AUTH_PATHS = ["/signin", "/auth"];

/**
 * Returns `raw` if it is a relative path starting with a single `/`, otherwise undefined.
 * Rejects `//host`, backslashes (browsers read `\` as `/`), whitespace and control characters
 * (browsers drop tabs/newlines, turning `/\t/evil` into `//evil`), and sign-in pages.
 */
export function safeNextPath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LENGTH) return undefined;
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\\\u0000-\u001f\u007f\s]/.test(raw)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw, BASE);
  } catch {
    return undefined;
  }
  if (url.origin !== BASE) return undefined;
  if (AUTH_PATHS.some((p) => url.pathname === p || url.pathname.startsWith(p + "/"))) return undefined;
  return raw;
}

/** `/signin`, with `?next=` when there is a safe one. */
export function signinHref(next?: string): string {
  const safe = safeNextPath(next);
  return safe ? `/signin?next=${encodeURIComponent(safe)}` : "/signin";
}

/** Google sign-in start (a plain navigation: the API answers with a 302 to Google). */
export function googleStartHref(next?: string): string {
  const safe = safeNextPath(next);
  return safe ? `/api/auth/google/start?next=${encodeURIComponent(safe)}` : "/api/auth/google/start";
}
