import 'server-only';

import { Resolver } from 'node:dns/promises';
import {
  MAIN_SCHEMA,
  findSiteByDomain,
  listAllRegistryRows,
  normalizeHost,
} from '@/lib/sites';
import { findForeignRouter } from '@/lib/site-conflicts';
import { isRouted, listRoutedDomains, routeDomain, routingEnabled, syncRoutes } from '@/lib/site-routing';

/**
 * Status and connection of custom domains: DNS check, route activation and a
 * live probe of the published site over HTTPS.
 */

export interface DnsStatus {
  ok: boolean;
  /** Addresses the domain resolves to now. */
  found: string[];
  /** Addresses it must resolve to. */
  expected: string[];
  /** CNAME target when the domain is an alias. */
  cname: string | null;
}

export type SslState = 'none' | 'pending' | 'ok' | 'error';

export interface DomainStatus {
  domain: string;
  dns: DnsStatus;
  /** A proxy route exists for the domain. */
  connected: boolean;
  routing_enabled: boolean;
  ssl: { state: SslState; message?: string };
  /** The domain answers over HTTPS with this app and the right site. */
  online: boolean;
  /** Another app on this server already serves the domain; it is never connected. */
  conflict?: boolean;
}

// Public resolvers: the answer must be what the world sees, not a stale local cache
const resolver = new Resolver();
resolver.setServers(['1.1.1.1', '8.8.8.8']);

function editorHostname(): string | null {
  try {
    return process.env.NEXT_PUBLIC_SITE_URL ? new URL(process.env.NEXT_PUBLIC_SITE_URL).hostname : null;
  } catch {
    return null;
  }
}

/** Addresses of this server: SITES_SERVER_IP, or whatever the editor host resolves to. */
export async function expectedAddresses(): Promise<string[]> {
  if (process.env.SITES_SERVER_IP) {
    return process.env.SITES_SERVER_IP.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const host = editorHostname();
  if (!host) return [];
  try {
    return await resolver.resolve4(host);
  } catch {
    return [];
  }
}

export async function checkDns(domain: string, expected?: string[]): Promise<DnsStatus> {
  const want = expected ?? (await expectedAddresses());
  let found: string[] = [];
  let cname: string | null = null;
  try {
    found = await resolver.resolve4(domain);
  } catch {
    found = [];
  }
  try {
    cname = (await resolver.resolveCname(domain))[0] ?? null;
  } catch {
    cname = null;
  }
  return { ok: found.length > 0 && found.some((ip) => want.includes(ip)), found, expected: want, cname };
}

const TLS_ERROR = /CERT|TLS|SSL|self[- ]signed|altname/i;

/** Ask the domain itself, over HTTPS, which site answers. */
async function probe(domain: string, expectedSchema: string): Promise<{ ssl: DomainStatus['ssl']; online: boolean }> {
  try {
    const res = await fetch(`https://${domain}/.well-known/ycode-site?t=${Date.now()}`, {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => null) as { ycode?: boolean; site?: string } | null;
    if (res.ok && body?.ycode) {
      if (body.site === expectedSchema) return { ssl: { state: 'ok' }, online: true };
      return { ssl: { state: 'error', message: 'O domínio responde, mas com outro site' }, online: false };
    }
    return { ssl: { state: 'error', message: `O domínio responde (HTTP ${res.status}), mas não é este app` }, online: false };
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const text = `${cause?.code ?? ''} ${cause?.message ?? ''} ${(error as Error).message}`;
    if (TLS_ERROR.test(text)) {
      return { ssl: { state: 'pending', message: 'Emitindo o certificado SSL. Costuma levar até 2 minutos.' }, online: false };
    }
    return { ssl: { state: 'pending', message: 'Aguardando o domínio responder' }, online: false };
  }
}

/**
 * Check a domain and connect it when ready. Safe to call repeatedly (the panel
 * polls it): the route is added once, and only after DNS points here, so the
 * certificate request does not fail and burn the issuer's rate limit.
 */
export async function verifyDomain(domainInput: string, options: { force?: boolean } = {}): Promise<DomainStatus> {
  const domain = normalizeHost(domainInput);
  const owner = await findSiteByDomain(domain);
  if (!owner) throw new Error('Domain not found');

  const enabled = routingEnabled();
  const dns = await checkDns(domain);

  let connected = await isRouted(domain);

  // The proxy file is derived from the database: rewrite it if it was lost or reset
  if (connected) await syncRoutes();

  if (!connected) {
    if (!dns.ok && !options.force) {
      return { domain, dns, connected: false, routing_enabled: enabled, ssl: { state: 'none' }, online: false };
    }

    // Already answered by this app (a route created by hand in the hosting dashboard)
    const before = await probe(domain, owner.schema_name);
    if (before.online) {
      return { domain, dns, connected: true, routing_enabled: enabled, ssl: before.ssl, online: true };
    }

    // Answered by another app: never add a second route for the same domain
    const foreign = await findForeignRouter(domain);
    if (foreign) {
      return {
        domain,
        dns,
        connected: false,
        routing_enabled: enabled,
        ssl: { state: 'error', message: `Este domínio já é servido por outro app deste servidor (${foreign}). Não foi conectado, para não tirar o tráfego dele.` },
        online: false,
        conflict: true,
      };
    }

    if (!enabled) {
      return { domain, dns, connected: false, routing_enabled: false, ssl: { state: 'none' }, online: false };
    }
    await routeDomain(domain);
    connected = true;
  }

  const { ssl, online } = await probe(domain, owner.schema_name);
  return { domain, dns, connected, routing_enabled: enabled, ssl, online };
}

export interface SiteView {
  id: string;
  name: string;
  schema_name: string;
  is_main: boolean;
  created_at: string | null;
  domains: { domain: string; connected: boolean }[];
}

export interface SitesOverview {
  sites: SiteView[];
  meta: { routing_enabled: boolean; server_ips: string[]; editor_host: string | null };
}

/** Everything the panel shows: main site first, then the others, with connection flags. */
export async function getSitesOverview(): Promise<SitesOverview> {
  const [rows, routed, ips] = await Promise.all([listAllRegistryRows(), listRoutedDomains(), expectedAddresses()]);
  const toView = (row: (typeof rows)[number]): SiteView => ({
    id: row.id,
    name: row.name,
    schema_name: row.schema_name,
    is_main: row.schema_name === MAIN_SCHEMA,
    created_at: row.created_at,
    domains: row.domains.map((d) => ({ domain: d, connected: routed.has(normalizeHost(d)) })),
  });

  const main = rows.find((r) => r.schema_name === MAIN_SCHEMA);
  const mainView: SiteView = main
    ? { ...toView(main), name: 'Main site' }
    : { id: 'main', name: 'Main site', schema_name: MAIN_SCHEMA, is_main: true, created_at: null, domains: [] };

  return {
    sites: [mainView, ...rows.filter((r) => r.schema_name !== MAIN_SCHEMA).map(toView)],
    meta: { routing_enabled: routingEnabled(), server_ips: ips, editor_host: editorHostname() },
  };
}
