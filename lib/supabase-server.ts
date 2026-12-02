import { AsyncLocalStorage } from 'async_hooks';

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { credentials } from './credentials';
import { parseSupabaseConfig } from './supabase-config-parser';
import type { SupabaseConfig, SupabaseCredentials } from '@/types';
import { withLimit } from './supabase-limiter';

/**
 * Supabase Server Client
 *
 * Creates authenticated Supabase clients for server-side operations
 * Credentials are fetched from file-based storage or environment variables
 */

/**
 * Explicit tenant context for code running outside of a Next.js request
 * (e.g. fire-and-forget webhook processing where headers() is unavailable).
 */
export const tenantStore = new AsyncLocalStorage<string>();

/** Site IDs are Postgres schema names: lowercase, digits and underscores only. */
export const TENANT_ID_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;

/** Run an async function with an explicit tenant context. */
export function runWithTenantId<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return tenantStore.run(tenantId, fn);
}

/**
 * Get Supabase credentials from storage
 * Parses the stored config to extract all necessary details
 */
async function getSupabaseCredentials(): Promise<SupabaseCredentials | null> {
  const config = await credentials.get<SupabaseConfig>('supabase_config');

  if (!config) {
    return null;
  }

  try {
    return parseSupabaseConfig(config);
  } catch (error) {
    console.error('[getSupabaseCredentials] Failed to parse config:', error);
    return null;
  }
}

/**
 * Get Supabase configuration (exported for use in knex-client)
 * Alias for getSupabaseCredentials
 */
export const getSupabaseConfig = getSupabaseCredentials;

const globalForSupabase = globalThis as unknown as {
  __supabaseClients?: Map<string, SupabaseClient>;
};

/**
 * Get Supabase client with service role key (admin access)
 *
 * Multi-site: each site lives in its own Postgres schema. The client for a site
 * is created with `db.schema` set to that schema, so PostgREST routes every
 * query to it. The default site (no tenant) keeps using `public`.
 * Clients are cached per credentials + schema on globalThis so they survive
 * Next.js HMR in dev mode.
 */
export async function getSupabaseAdmin(tenantId?: string): Promise<SupabaseClient | null> {
  const creds = await getSupabaseCredentials();

  if (!creds) {
    console.error('[getSupabaseAdmin] No credentials returned!');
    return null;
  }

  const tenant = tenantId ?? (await getTenantIdFromHeaders());
  const credKey = `${creds.projectUrl}:${creds.serviceRoleKey}:${tenant ?? 'public'}`;

  const clients = (globalForSupabase.__supabaseClients ??= new Map());
  const cached = clients.get(credKey);
  if (cached) return cached;

  const limitedFetch: typeof globalThis.fetch = (input, init) =>
    withLimit(() => globalThis.fetch(input, init));

  const client = createClient(creds.projectUrl, creds.serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    ...(tenant ? { db: { schema: tenant } } : {}),
    global: { fetch: limitedFetch },
  }) as unknown as SupabaseClient;

  clients.set(credKey, client);
  return client;
}

/**
 * Test Supabase connection with full config
 */
export async function testSupabaseConnection(
  config: SupabaseConfig
): Promise<{ success: boolean; error?: string }> {
  try {
    const parsed = parseSupabaseConfig(config);

    const client = createClient(parsed.projectUrl, parsed.serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

    const { error } = await client.auth.admin.listUsers({
      page: 1,
      perPage: 1,
    });

    if (error) {
      console.error('[testSupabaseConnection] Failed:', { url: parsed.projectUrl, error: error.message, status: error.status });
      return { success: false, error: error.message };
    }

    return { success: true };
  } catch (error) {
    console.error('[testSupabaseConnection] Failed:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Connection failed',
    };
  }
}

/**
 * Get the current site (tenant) ID.
 *
 * Multi-site: the tenant is the Postgres schema name of the site. It comes from
 * an explicit context (`runWithTenantId`) or from the `x-tenant-id` request
 * header, which only the proxy sets (it strips any client-supplied value).
 * Returns null for the default site (schema `public`).
 */
export async function getTenantIdFromHeaders(): Promise<string | null> {
  const explicit = tenantStore.getStore();
  if (explicit) return explicit;

  try {
    const { headers } = await import('next/headers');
    const value = (await headers()).get('x-tenant-id');
    return value && TENANT_ID_PATTERN.test(value) ? value : null;
  } catch {
    // Outside a request (build, scripts)
    return null;
  }
}

/**
 * Execute raw SQL query
 */
export async function executeSql(sql: string): Promise<{ success: boolean; error?: string }> {
  const client = await getSupabaseAdmin();

  if (!client) {
    return { success: false, error: 'Supabase not configured' };
  }

  try {
    const { error } = await client.rpc('exec_sql', { sql });

    if (error) {
      return { success: false, error: error.message };
    }

    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'SQL execution failed',
    };
  }
}
