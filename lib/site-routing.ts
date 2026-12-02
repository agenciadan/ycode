import 'server-only';

import { readFile, writeFile } from 'node:fs/promises';
import { getKnexClient } from '@/lib/knex-client';
import { ensureRegistry, normalizeHost } from '@/lib/sites';

/**
 * Proxy routes for custom domains.
 *
 * A domain only reaches this app when the reverse proxy (Traefik, as set up by
 * Dokploy) has a route for it, and the proxy needs that route to request the
 * domain's SSL certificate. This module owns one Traefik dynamic-config file
 * that lists a route per connected domain, so connecting a domain in the sites
 * panel needs no change in the hosting dashboard.
 *
 *   SITES_TRAEFIK_FILE   path of that file inside the container (it must be a
 *                        bind mount of a file Traefik watches). Unset = disabled.
 *   SITES_UPSTREAM_URL   address the proxy uses to reach this app, for example
 *                        http://my-container-name:3002 (container name on the
 *                        proxy's network, not a generic service name).
 *   SITES_CERT_RESOLVER  name of the proxy's certificate resolver (default
 *                        "letsencrypt", the Dokploy default).
 */

const DOMAIN_SAFE = /^[a-z0-9.-]+$/;

export function routingEnabled(): boolean {
  return Boolean(process.env.SITES_TRAEFIK_FILE && process.env.SITES_UPSTREAM_URL);
}

export async function listRoutedDomains(): Promise<Set<string>> {
  await ensureRegistry();
  const knex = await getKnexClient(null);
  const { rows } = await knex.raw('SELECT domain FROM public.ycode_routed_domains');
  return new Set((rows as { domain: string }[]).map((r) => normalizeHost(r.domain)));
}

function routerName(domain: string): string {
  return `ycode-sites-${domain.replace(/[^a-z0-9]+/g, '-')}`;
}

function buildConfig(domains: string[]): string {
  const upstream = process.env.SITES_UPSTREAM_URL as string;
  const resolver = process.env.SITES_CERT_RESOLVER || 'letsencrypt';

  const lines: string[] = [
    '# Managed by the Ycode sites panel. Do not edit: changes are overwritten.',
    'http:',
    '  middlewares:',
    '    ycode-sites-https:',
    '      redirectScheme:',
    '        scheme: https',
    '        permanent: true',
    '  services:',
    '    ycode-sites:',
    '      loadBalancer:',
    '        servers:',
    `          - url: "${upstream}"`,
  ];

  if (domains.length > 0) {
    lines.push('  routers:');
    for (const domain of domains) {
      if (!DOMAIN_SAFE.test(domain)) continue; // never write anything unexpected into the proxy config
      const name = routerName(domain);
      lines.push(
        `    ${name}-web:`,
        `      rule: "Host(\`${domain}\`)"`,
        '      entryPoints: [web]',
        '      middlewares: [ycode-sites-https]',
        '      service: ycode-sites',
        `    ${name}-secure:`,
        `      rule: "Host(\`${domain}\`)"`,
        '      entryPoints: [websecure]',
        '      service: ycode-sites',
        '      tls:',
        `        certResolver: ${resolver}`
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

/** Rewrite the proxy file from the list of connected domains. */
export async function syncRoutes(): Promise<void> {
  if (!routingEnabled()) return;
  const domains = [...(await listRoutedDomains())].sort();
  const file = process.env.SITES_TRAEFIK_FILE as string;
  const next = buildConfig(domains);
  // Unchanged file: leave it, so the proxy does not reload for nothing
  if ((await readFile(file, 'utf8').catch(() => null)) === next) return;
  // In place (truncate + write): the file is a single-file bind mount
  await writeFile(file, next, 'utf8');
}

export async function isRouted(domain: string): Promise<boolean> {
  return (await listRoutedDomains()).has(normalizeHost(domain));
}

/** Connect a domain: store it and add its route. */
export async function routeDomain(domain: string): Promise<void> {
  await ensureRegistry();
  const knex = await getKnexClient(null);
  await knex.raw('INSERT INTO public.ycode_routed_domains (domain) VALUES (?) ON CONFLICT (domain) DO NOTHING', [normalizeHost(domain)]);
  await syncRoutes();
}

/** Disconnect a domain: drop its route. */
export async function unrouteDomain(domain: string): Promise<void> {
  await ensureRegistry();
  const knex = await getKnexClient(null);
  await knex.raw('DELETE FROM public.ycode_routed_domains WHERE domain = ?', [normalizeHost(domain)]);
  await syncRoutes();
}
