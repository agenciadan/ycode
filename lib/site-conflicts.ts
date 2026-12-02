import 'server-only';

/**
 * Detects a domain that another app on the same proxy already serves, so the
 * sites panel never adds a second route for it (that could take traffic away
 * from the other app).
 *
 *   SITES_TRAEFIK_API        proxy API reachable from this container, for example
 *                            http://dokploy-traefik:8080. Unset = no check.
 *   SITES_OWN_ROUTER_PREFIX  routes whose name starts with this belong to this
 *                            app (for example the ones Dokploy creates for it).
 */

interface ProxyRouter {
  name: string;
  rule: string;
  provider?: string;
}

/** Name of a route, not owned by this app, that already answers for the domain. */
export async function findForeignRouter(domain: string): Promise<string | null> {
  const api = process.env.SITES_TRAEFIK_API;
  if (!api) return null;

  try {
    const res = await fetch(`${api.replace(/\/$/, '')}/api/http/routers?search=${encodeURIComponent(domain)}&per_page=100`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const routers = (await res.json()) as ProxyRouter[];
    const own = process.env.SITES_OWN_ROUTER_PREFIX;
    const needle = `Host(\`${domain}\`)`;

    const foreign = routers.find((r) =>
      r.rule?.includes(needle)
      && !r.name.startsWith('ycode-sites-')
      && !(own && r.name.startsWith(own))
    );
    return foreign ? foreign.name.replace(/@.*$/, '') : null;
  } catch {
    return null; // proxy API unavailable: the HTTPS probe still protects
  }
}
