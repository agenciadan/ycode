import 'server-only';

import { getKnexClient } from '@/lib/knex-client';
import { TENANT_ID_PATTERN, runWithTenantId } from '@/lib/supabase-server';
import { runMigrations } from '@/lib/services/migrationService';
import { runSeeds } from '@/lib/services/seedService';
import { findForeignRouter } from '@/lib/site-conflicts';

/**
 * Multi-site registry and provisioning.
 *
 * A site is a Postgres schema (`site_<slug>`) inside the same Supabase database,
 * served on its own domain(s). The default site stays in `public` and answers
 * every host that no registered site claims. The registry lives in
 * `public.ycode_sites`.
 */

export interface Site {
  id: string;
  name: string;
  schema_name: string;
  domains: string[];
  created_at: string;
}

const SYSTEM_SCHEMAS = ['public', 'storage', 'graphql_public'];
const DOMAIN_PATTERN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

const globalForSites = globalThis as unknown as {
  __sitesCache?: { at: number; byHost: Map<string, string>; schemas: Set<string> };
};

/** Cookie that selects which site the editor works on (main editor host). */
export const SITE_COOKIE = 'ycode-site';
const CACHE_MS = 15_000;

let registryPromise: Promise<void> | null = null;

/**
 * Create the registry tables when missing. Safe to call repeatedly and
 * concurrently: one run per process, and an advisory lock across processes
 * (parallel CREATE TABLE IF NOT EXISTS can still fail on a catalog race).
 */
export function ensureRegistry(): Promise<void> {
  if (!registryPromise) {
    registryPromise = createRegistryTables().catch((error) => {
      registryPromise = null;
      throw error;
    });
  }
  return registryPromise;
}

async function createRegistryTables(): Promise<void> {
  const root = await getKnexClient(null);
  await root.transaction(async (knex) => {
    await knex.raw('SELECT pg_advisory_xact_lock(727401)');
    await knex.raw(`
    CREATE TABLE IF NOT EXISTS public.ycode_sites (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      schema_name TEXT NOT NULL UNIQUE,
      domains TEXT[] NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
    // Internal table: no access through the public API (service role bypasses RLS)
    await knex.raw('ALTER TABLE public.ycode_sites ENABLE ROW LEVEL SECURITY');

    // Domains that already have a proxy route (see lib/site-routing.ts)
    await knex.raw(`
    CREATE TABLE IF NOT EXISTS public.ycode_routed_domains (
      domain TEXT PRIMARY KEY,
      routed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
    await knex.raw('ALTER TABLE public.ycode_routed_domains ENABLE ROW LEVEL SECURITY');
  });
}

/** Schema name used in the registry for the main site (domains only). */
export const MAIN_SCHEMA = 'public';

/** Registered sites, not including the main site. */
export async function listSites(): Promise<Site[]> {
  await ensureRegistry();
  const knex = await getKnexClient(null);
  const { rows } = await knex.raw('SELECT * FROM public.ycode_sites WHERE schema_name <> ? ORDER BY created_at', [MAIN_SCHEMA]);
  return rows as Site[];
}

/** Every registry row, main site included (used for domain checks). */
export async function listAllRegistryRows(): Promise<Site[]> {
  await ensureRegistry();
  const knex = await getKnexClient(null);
  const { rows } = await knex.raw('SELECT * FROM public.ycode_sites ORDER BY created_at');
  return rows as Site[];
}

/** Normalize a Host header or domain: lowercase, no port, no trailing dot. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

async function loadSitesCache(): Promise<NonNullable<typeof globalForSites.__sitesCache>> {
  const cache = globalForSites.__sitesCache;
  if (cache && Date.now() - cache.at <= CACHE_MS) return cache;

  const byHost = new Map<string, string>();
  const schemas = new Set<string>();

  const knex = await getKnexClient(null);
  const { rows } = await knex.raw(`SELECT to_regclass('public.ycode_sites') IS NOT NULL AS ok`);
  if (rows[0]?.ok) {
    const sites = await knex.raw('SELECT schema_name, domains FROM public.ycode_sites');
    for (const site of sites.rows as Pick<Site, 'schema_name' | 'domains'>[]) {
      if (site.schema_name !== MAIN_SCHEMA) schemas.add(site.schema_name);
      for (const domain of site.domains) byHost.set(normalizeHost(domain), site.schema_name);
    }
  }

  globalForSites.__sitesCache = { at: Date.now(), byHost, schemas };
  return globalForSites.__sitesCache;
}

/**
 * Paths that belong to the editor (builder UI, its API, previews, templates).
 * `/a/` is the image proxy: the editor shows uploaded images through it, so it
 * must read the same site the editor is working on.
 */
function isEditorPath(pathname: string): boolean {
  return pathname.startsWith('/ycode') || pathname.startsWith('/api/templates') || pathname.startsWith('/a/');
}

/** The sites dashboard always works on the main site, whatever site is selected. */
function isSitesAdminPath(pathname: string): boolean {
  return pathname === '/ycode/sites' || pathname.startsWith('/ycode/sites/') || pathname.startsWith('/ycode/api/sites');
}

/**
 * Decide which site a request belongs to (null = the main site, schema `public`).
 *
 * 1. A host registered as a site's domain serves that site (published site and
 *    its editor), so each site can be published on its own custom domain.
 * 2. On any other host, editor paths follow the site picked in the sites
 *    dashboard (cookie), so one editor address and one login serve every site.
 * 3. Everything else is the main site.
 * On any failure the main site answers.
 */
export async function resolveTenant(input: {
  host: string | null;
  pathname: string;
  siteCookie?: string | null;
}): Promise<string | null> {
  try {
    const cache = await loadSitesCache();

    const byHost = input.host ? cache.byHost.get(normalizeHost(input.host)) : undefined;
    if (byHost === MAIN_SCHEMA) return null;
    if (byHost) return byHost;

    if (isEditorPath(input.pathname) && !isSitesAdminPath(input.pathname)) {
      const selected = input.siteCookie;
      if (selected && cache.schemas.has(selected)) return selected;
    }
    return null;
  } catch (error) {
    console.error('[sites] Failed to resolve site, using main site:', error);
    return null;
  }
}

/** The domain a site is published on (first one registered), or null. */
export async function getSitePrimaryDomain(schema: string): Promise<string | null> {
  try {
    const cache = await loadSitesCache();
    for (const [host, owner] of cache.byHost) if (owner === schema) return host;
  } catch {
    // fall through: no domain known
  }
  return null;
}

/** True when the schema is a registered site. */
export async function isRegisteredSite(schema: string): Promise<boolean> {
  return (await loadSitesCache()).schemas.has(schema);
}

export function invalidateSitesCache(): void {
  globalForSites.__sitesCache = undefined;
}

function slugify(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 30);
}

/** Expose the site schemas through PostgREST (in-database config) and reload it. */
async function exposeSchemas(schemas: string[]): Promise<void> {
  const knex = await getKnexClient(null);
  const list = [...SYSTEM_SCHEMAS, ...schemas].join(',');
  await knex.raw(`ALTER ROLE authenticator SET pgrst.db_schemas = '${list}'`);
  await knex.raw("NOTIFY pgrst, 'reload config'");
  await knex.raw("NOTIFY pgrst, 'reload schema'");
}

export interface CreateSiteInput {
  name: string;
  /** Optional: a site can be created first and get its domain later. */
  domain?: string;
}

/**
 * Create a site: schema, API grants, migrations, seeds, registry row.
 * Steps are ordered so a failure leaves nothing registered (the schema can be
 * dropped and the call retried).
 */
export async function createSite(input: CreateSiteInput): Promise<Site> {
  const name = input.name.trim();
  let domain = input.domain ? normalizeHost(input.domain) : '';

  if (!name) throw new Error('Site name is required');
  if (domain) assertUsableDomain(domain);

  const slug = slugify(name);
  if (slug.length < 2) throw new Error('Site name must contain letters or numbers');
  const schema = `site_${slug}`;
  if (!TENANT_ID_PATTERN.test(schema)) throw new Error('Invalid site name');

  const existing = await listSites();
  if (existing.some((s) => s.schema_name === schema)) throw new Error(`A site named "${name}" already exists`);
  if (domain) await assertDomainFree(domain);

  // Every site gets an address of its own, so it never depends on the editor's address
  if (!domain) domain = (await pickDefaultDomain(slug)) ?? '';

  const knex = await getKnexClient(null);

  await knex.raw(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await knex.raw(`GRANT USAGE ON SCHEMA "${schema}" TO anon, authenticated, service_role`);
  await knex.raw(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT ALL ON TABLES TO anon, authenticated, service_role`);
  await knex.raw(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT ALL ON SEQUENCES TO anon, authenticated, service_role`);
  await knex.raw(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role`);

  const migration = await runWithTenantId(schema, () => runMigrations());
  if (!migration.success) {
    throw new Error(`Migrations failed${migration.failed ? ` at ${migration.failed}` : ''}: ${migration.error}`);
  }

  await runWithTenantId(schema, () => runSeeds());

  await exposeSchemas([...existing.map((s) => s.schema_name), schema]);

  const { rows } = await knex.raw(
    'INSERT INTO public.ycode_sites (name, schema_name, domains) VALUES (?, ?, ?) RETURNING *',
    [name, schema, domain ? [domain] : []]
  );
  invalidateSitesCache();

  return rows[0] as Site;
}

/**
 * Own subdomain for a new site: `<name>.<base>`. The base is SITES_DEFAULT_DOMAIN
 * or the editor's parent domain (ycode.example.com -> example.com), which needs a
 * wildcard DNS record. Returns null when no base is known or the address is taken.
 */
async function pickDefaultDomain(slug: string): Promise<string | null> {
  let base = process.env.SITES_DEFAULT_DOMAIN?.trim().toLowerCase() || '';
  if (!base) {
    const host = editorHost();
    const labels = host ? host.split('.') : [];
    if (labels.length >= 3) base = labels.slice(1).join('.');
  }
  if (!base) return null;
  const label = slug.replace(/_/g, '-').replace(/^-+|-+$/g, '');
  if (!label) return null;
  const candidate = `${label}.${base}`;
  try {
    assertUsableDomain(candidate);
    await assertDomainFree(candidate);
    return candidate;
  } catch {
    return null;
  }
}

/** Host of the editor (this app's own address), which can not be a site domain. */
function editorHost(): string | null {
  try {
    return process.env.NEXT_PUBLIC_SITE_URL ? normalizeHost(new URL(process.env.NEXT_PUBLIC_SITE_URL).hostname) : null;
  } catch {
    return null;
  }
}

function assertUsableDomain(domain: string): void {
  if (!DOMAIN_PATTERN.test(domain)) throw new Error('Domínio inválido. Use algo como www.meusite.com.br');
  if (domain === editorHost()) throw new Error('Este é o endereço do próprio editor; use outro domínio');
}

async function assertDomainFree(domain: string): Promise<void> {
  const rows = await listAllRegistryRows();
  if (rows.some((r) => r.domains.map(normalizeHost).includes(domain))) {
    throw new Error(`O domínio ${domain} já está em uso por um site`);
  }
  const foreign = await findForeignRouter(domain);
  if (foreign) {
    throw new Error(`O domínio ${domain} já é servido por outro app neste servidor (${foreign}). Ligá-lo a um site tiraria o tráfego desse app.`);
  }
}

/** Find the registry row that owns a domain. */
export async function findSiteByDomain(domainInput: string): Promise<Site | null> {
  const domain = normalizeHost(domainInput);
  const rows = await listAllRegistryRows();
  return rows.find((r) => r.domains.map(normalizeHost).includes(domain)) ?? null;
}

/** Attach another domain to a site (schema `public` = the main site). */
export async function addSiteDomain(schema: string, domainInput: string): Promise<Site> {
  const domain = normalizeHost(domainInput);
  assertUsableDomain(domain);
  await assertDomainFree(domain);

  const knex = await getKnexClient(null);
  if (schema === MAIN_SCHEMA) {
    // The main site has no row until it gets its first domain
    await knex.raw(
      `INSERT INTO public.ycode_sites (name, schema_name, domains) VALUES ('Main site', ?, '{}')
       ON CONFLICT (schema_name) DO NOTHING`,
      [MAIN_SCHEMA]
    );
  } else if (!(await listSites()).some((s) => s.schema_name === schema)) {
    throw new Error('Site not found');
  }

  const { rows } = await knex.raw(
    'UPDATE public.ycode_sites SET domains = array_append(domains, ?) WHERE schema_name = ? RETURNING *',
    [domain, schema]
  );
  invalidateSitesCache();
  return rows[0] as Site;
}

/** Detach a domain from whichever site owns it. */
export async function removeSiteDomain(domainInput: string): Promise<void> {
  const domain = normalizeHost(domainInput);
  const owner = await findSiteByDomain(domain);
  if (!owner) throw new Error('Domain not found');

  const knex = await getKnexClient(null);
  await knex.raw('UPDATE public.ycode_sites SET domains = array_remove(domains, ?) WHERE schema_name = ?', [domain, owner.schema_name]);
  invalidateSitesCache();
}

/**
 * Delete a site and all of its data: registry row and schema (pages, CMS,
 * settings) go in one transaction. Returns what the caller must clean up
 * afterwards: the site's domains (proxy routes) and its uploaded files.
 * The main site can not be deleted.
 */
export async function deleteSite(schema: string): Promise<{ domains: string[]; storagePaths: string[] }> {
  if (schema === MAIN_SCHEMA) throw new Error('O site principal não pode ser excluído');
  if (!TENANT_ID_PATTERN.test(schema)) throw new Error('Invalid site');

  const site = (await listSites()).find((s) => s.schema_name === schema);
  if (!site) throw new Error('Site not found');

  const knex = await getKnexClient(null);

  // Files of this site that no other site uses (best effort, read before the data is gone)
  const pathsOf = async (sch: string): Promise<string[]> => {
    try {
      const { rows } = await knex.raw(`SELECT storage_path FROM "${sch}".assets WHERE storage_path IS NOT NULL`);
      return (rows as { storage_path: string }[]).map((r) => r.storage_path);
    } catch {
      return [];
    }
  };
  const others = (await listSites()).filter((s) => s.schema_name !== schema).map((s) => s.schema_name);
  const used = new Set<string>();
  for (const sch of [MAIN_SCHEMA, ...others]) for (const path of await pathsOf(sch)) used.add(path);
  const storagePaths = (await pathsOf(schema)).filter((path) => !used.has(path));

  await knex.transaction(async (trx) => {
    await trx.raw('DELETE FROM public.ycode_sites WHERE schema_name = ?', [schema]);
    await trx.raw(`DROP SCHEMA "${schema}" CASCADE`);
  });
  invalidateSitesCache();
  await exposeSchemas(others);

  return { domains: site.domains, storagePaths };
}
