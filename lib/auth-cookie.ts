/**
 * Cookie options for the Supabase auth session.
 *
 * Multi-site: every site has its own domain, and cookies are per domain, so each
 * site would ask for its own login. Setting AUTH_COOKIE_DOMAIN (for example
 * `.example.com`) shares the session across sites that are subdomains of it.
 * Unset, cookies keep the default (current host only).
 */
export function getAuthCookieOptions(): { domain?: string } {
  const domain = process.env.AUTH_COOKIE_DOMAIN || process.env.NEXT_PUBLIC_AUTH_COOKIE_DOMAIN;
  return domain ? { domain } : {};
}
