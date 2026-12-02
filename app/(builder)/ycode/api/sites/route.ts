import { noCache } from '@/lib/api-response';
import { getTenantIdFromHeaders } from '@/lib/supabase-server';
import { createSite, deleteSite, listSites } from '@/lib/sites';
import { syncRoutes, unrouteDomain } from '@/lib/site-routing';
import { deleteStorageFiles } from '@/lib/storage-utils';
import { getSitesOverview } from '@/lib/site-domains';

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
    return noCache(await getSitesOverview());
  } catch (error) {
    console.error('[GET /ycode/api/sites]', error);
    return noCache({ error: 'Failed to list sites' }, 500);
  }
}

/** POST /ycode/api/sites — create a site { name, domain? } */
export async function POST(request: Request) {
  const rejected = await rejectIfNotMainSite();
  if (rejected) return rejected;

  try {
    const body = await request.json();
    const site = await createSite({ name: String(body?.name ?? ''), domain: body?.domain ? String(body.domain) : undefined });
    return noCache({ data: site }, 201);
  } catch (error) {
    console.error('[POST /ycode/api/sites]', error);
    return noCache({ error: error instanceof Error ? error.message : 'Failed to create site' }, 400);
  }
}

/** DELETE /ycode/api/sites — delete a site and its data { schema_name, confirm_name } */
export async function DELETE(request: Request) {
  const rejected = await rejectIfNotMainSite();
  if (rejected) return rejected;

  try {
    const body = await request.json();
    const schema = String(body?.schema_name ?? '');
    const site = (await listSites()).find((s) => s.schema_name === schema);
    if (!site) return noCache({ error: 'Site not found' }, 404);
    // Typed confirmation, checked here too so a stray request can not delete a site
    if (String(body?.confirm_name ?? '').trim() !== site.name) {
      return noCache({ error: 'O nome digitado não confere com o nome do site' }, 400);
    }

    const { domains, storagePaths } = await deleteSite(schema);
    for (const domain of domains) await unrouteDomain(domain);
    await syncRoutes();
    const files = await deleteStorageFiles(storagePaths);
    return noCache({ data: { schema_name: schema, domains: domains.length, files } });
  } catch (error) {
    console.error('[DELETE /ycode/api/sites]', error);
    return noCache({ error: error instanceof Error ? error.message : 'Failed to delete site' }, 400);
  }
}
