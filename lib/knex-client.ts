import knex, { Knex } from 'knex';
import knexfileConfig from '../knexfile';
import { getTenantIdFromHeaders } from './supabase-server';

/**
 * Knex Client for Ycode Migrations
 *
 * Creates a knex instance connected to the user's Supabase PostgreSQL database
 * Uses configuration from knexfile.ts based on NODE_ENV
 *
 * The instance is stored on globalThis so it survives Next.js HMR in dev mode.
 * Without this, each hot reload re-evaluates the module, resets the module-level
 * variable to null, and creates a new pool — leaking the old pool's PostgreSQL
 * connections until the database is exhausted.
 */

const globalForKnex = globalThis as unknown as { __knexInstances?: Map<string, Knex> };

const DEFAULT_KEY = '__default__';

/**
 * Get or create the knex instance for a site.
 *
 * Multi-site: each site has its own Postgres schema. A site's instance sets
 * `searchPath` to that schema, so unqualified table names (and the migrations
 * table) resolve inside it. The default site keeps the connection's own default
 * search path (`public`).
 */
export async function getKnexClient(tenantId?: string | null): Promise<Knex> {
  // `null` means the default site explicitly; `undefined` means "the current request's site"
  const tenant = tenantId === undefined ? await getTenantIdFromHeaders() : tenantId;
  const key = tenant ?? DEFAULT_KEY;

  const instances = (globalForKnex.__knexInstances ??= new Map());
  const existing = instances.get(key);
  if (existing) return existing;

  const environment = process.env.NODE_ENV || 'development';
  const config = knexfileConfig[environment];

  if (!config) {
    throw new Error(`No knex configuration found for environment: ${environment}`);
  }

  const instance = knex(
    tenant ? { ...config, searchPath: [tenant, 'extensions'] } : config
  );
  instances.set(key, instance);

  return instance;
}

/**
 * Close the knex connection of one site (the current request's site by default).
 * Other sites' pools stay open: requests for them may be in flight.
 */
export async function closeKnexClient(tenantId?: string | null): Promise<void> {
  const tenant = tenantId === undefined ? await getTenantIdFromHeaders() : tenantId;
  const key = tenant ?? DEFAULT_KEY;
  const instances = globalForKnex.__knexInstances;
  const instance = instances?.get(key);
  if (!instance) return;

  instances!.delete(key);
  await instance.destroy();
}

/**
 * Test database connection using stored credentials
 */
export async function testKnexConnection(): Promise<boolean> {
  try {
    const client = await getKnexClient();
    await client.raw('SELECT 1');
    return true;
  } catch (error) {
    console.error('[testKnexConnection] ✗ Database connection test failed:', {
      message: error instanceof Error ? error.message : 'Unknown error',
      code: (error as any)?.code,
      detail: (error as any)?.detail,
    });

    // Clean up on error
    try {
      await closeKnexClient();
    } catch (closeError) {
      console.error('[testKnexConnection] Error closing failed connection:', closeError);
    }

    return false;
  }
}

/**
 * Test database connection with Supabase credentials
 * Used during setup to validate credentials before storing them
 */
export async function testSupabaseDirectConnection(credentials: {
  dbHost: string;
  dbPort: number;
  dbName: string;
  dbUser: string;
  dbPassword: string;
  ssl?: boolean;
}): Promise<{
  success: boolean;
  error?: string;
}> {
  let testClient: Knex | null = null;

  try {

    // Create a temporary knex instance with the provided credentials
    testClient = knex({
      client: 'pg',
      connection: {
        host: credentials.dbHost,
        port: credentials.dbPort,
        database: credentials.dbName,
        user: credentials.dbUser,
        password: credentials.dbPassword,
        ssl: credentials.ssl === false ? false : { rejectUnauthorized: false },
      },
      pool: {
        min: 0,
        max: 1,
      },
    });

    // Test the connection
    await testClient.raw('SELECT 1');

    return { success: true };
  } catch (error) {
    console.error('[testSupabaseDirectConnection] ✗ Database connection test failed:', {
      message: error instanceof Error ? error.message : 'Unknown error',
      code: (error as any)?.code,
      detail: (error as any)?.detail,
    });

    return {
      success: false,
      error: error instanceof Error ? error.message : 'Database connection failed',
    };
  } finally {
    // Always clean up the test client
    if (testClient) {
      try {
        await testClient.destroy();
      } catch (closeError) {
        console.error('[testSupabaseDirectConnection] Error closing test connection:', closeError);
      }
    }
  }
}
