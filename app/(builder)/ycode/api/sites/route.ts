import { noCache } from '@/lib/api-response';
import { getTenantIdFromHeaders } from '@/lib/supabase-server';
import { addSiteDomain, createSite, listSites } from '@/lib/sites';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Sites are managed from the main site only (the default one, schema `public`),
 * so a site's own editor can not create or list other sites.
 * Authentication is enforced by the proxy.
 */
async function rejectIfNotMainSite() {
  if (await getTenantIdFromHeaders()) {
    return noCache({ error: 'Sites are managed from the main site' }, 403);
  }
  return null;
}

/** GET /ycode/api/sites — list sites */
export async function GET() {
  const rejected = await rejectIfNotMainSite();
  if (rejected) return rejected;

  try {
    return noCache({ data: await listSites() });
  } catch (error) {
    console.error('[GET /ycode/api/sites]', error);
    return noCache({ error: 'Failed to list sites' }, 500);
  }
}

/** POST /ycode/api/sites — create a site { name, domain } */
export async function POST(request: Request) {
  const rejected = await rejectIfNotMainSite();
  if (rejected) return rejected;

  try {
    const body = await request.json();
    const site = await createSite({ name: String(body?.name ?? ''), domain: String(body?.domain ?? '') });
    return noCache({ data: site }, 201);
  } catch (error) {
    console.error('[POST /ycode/api/sites]', error);
    return noCache({ error: error instanceof Error ? error.message : 'Failed to create site' }, 400);
  }
}

/** PATCH /ycode/api/sites — add a domain to a site { schema_name, domain } */
export async function PATCH(request: Request) {
  const rejected = await rejectIfNotMainSite();
  if (rejected) return rejected;

  try {
    const body = await request.json();
    const site = await addSiteDomain(String(body?.schema_name ?? ''), String(body?.domain ?? ''));
    return noCache({ data: site });
  } catch (error) {
    console.error('[PATCH /ycode/api/sites]', error);
    return noCache({ error: error instanceof Error ? error.message : 'Failed to add domain' }, 400);
  }
}
