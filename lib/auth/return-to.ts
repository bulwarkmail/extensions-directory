// Where a sign-in or sign-out sends the browser afterwards: only a path on
// this site, never another host.

/**
 * The path, or `fallback` for anything else: "//evil", "/\evil", "https:...",
 * control characters (browsers drop tabs and line ends, so "/\t/evil" would
 * become "//evil") and the API, whose sign-in routes would loop.
 */
export function safeReturnTo(value: string | null | undefined, fallback = "/dashboard"): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /[\x00-\x1f\x7f]/.test(value)) return fallback;
  if (value === "/api" || value.startsWith("/api/") || value.startsWith("/api?")) return fallback;
  return value.slice(0, 500);
}
