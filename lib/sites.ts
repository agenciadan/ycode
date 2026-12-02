import 'server-only';

import { getKnexClient } from '@/lib/knex-client';
import { TENANT_ID_PATTERN, runWithTenantId } from '@/lib/supabase-server';
import { runMigrations } from '@/lib/services/migrationService';
import { runSeeds } from '@/lib/services/seedService';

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

/** Create the registry table when missing. Safe to call repeatedly. */
async function ensureRegistry(): Promise<void> {
  const knex = await getKnexClient(null);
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
}

export async function listSites(): Promise<Site[]> {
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
      schemas.add(site.schema_name);
      for (const domain of site.domains) byHost.set(normalizeHost(domain), site.schema_name);
    }
  }

  globalForSites.__sitesCache = { at: Date.now(), byHost, schemas };
  return globalForSites.__sitesCache;
}

/** Paths that belong to the editor (builder UI, its API, previews, templates). */
function isEditorPath(pathname: string): boolean {
  return pathname.startsWith('/ycode') || pathname.startsWith('/api/templates');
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
  domain: string;
}

/**
 * Create a site: schema, API grants, migrations, seeds, registry row.
 * Steps are ordered so a failure leaves nothing registered (the schema can be
 * dropped and the call retried).
 */
export async function createSite(input: CreateSiteInput): Promise<Site> {
  const name = input.name.trim();
  const domain = normalizeHost(input.domain);

  if (!name) throw new Error('Site name is required');
  if (!DOMAIN_PATTERN.test(domain)) throw new Error('Invalid domain');

  const slug = slugify(name);
  if (slug.length < 2) throw new Error('Site name must contain letters or numbers');
  const schema = `site_${slug}`;
  if (!TENANT_ID_PATTERN.test(schema)) throw new Error('Invalid site name');

  const existing = await listSites();
  if (existing.some((s) => s.schema_name === schema)) throw new Error(`A site named "${name}" already exists`);
  if (existing.some((s) => s.domains.map(normalizeHost).includes(domain))) {
    throw new Error(`The domain ${domain} is already used by another site`);
  }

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
    [name, schema, [domain]]
  );
  invalidateSitesCache();

  return rows[0] as Site;
}

/** Attach another domain to a site. */
export async function addSiteDomain(schema: string, domainInput: string): Promise<Site> {
  const domain = normalizeHost(domainInput);
  if (!DOMAIN_PATTERN.test(domain)) throw new Error('Invalid domain');

  const sites = await listSites();
  const site = sites.find((s) => s.schema_name === schema);
  if (!site) throw new Error('Site not found');
  if (sites.some((s) => s.domains.map(normalizeHost).includes(domain))) {
    throw new Error(`The domain ${domain} is already used by a site`);
  }

  const knex = await getKnexClient(null);
  const { rows } = await knex.raw(
    'UPDATE public.ycode_sites SET domains = array_append(domains, ?) WHERE schema_name = ? RETURNING *',
    [domain, schema]
  );
  invalidateSitesCache();
  return rows[0] as Site;
}
