import { noCache } from '@/lib/api-response';
import { getTenantIdFromHeaders } from '@/lib/supabase-server';
import { addSiteDomain, findSiteByDomain, removeSiteDomain } from '@/lib/sites';
import { syncRoutes, unrouteDomain } from '@/lib/site-routing';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/** Domains are managed from the main site only. Authentication is enforced by the proxy. */
async function rejectIfNotMainSite() {
  if (await getTenantIdFromHeaders()) {
    return noCache({ error: 'Sites are managed from the main site' }, 403);
  }
  return null;
}

/** POST /ycode/api/sites/domains — add a domain { schema_name, domain } */
export async function POST(request: Request) {
  const rejected = await rejectIfNotMainSite();
  if (rejected) return rejected;

  try {
    const body = await request.json();
    const site = await addSiteDomain(String(body?.schema_name ?? ''), String(body?.domain ?? ''));
    return noCache({ data: site }, 201);
  } catch (error) {
    console.error('[POST /ycode/api/sites/domains]', error);
    return noCache({ error: error instanceof Error ? error.message : 'Failed to add domain' }, 400);
  }
}

/** DELETE /ycode/api/sites/domains — remove a domain and its proxy route { domain } */
export async function DELETE(request: Request) {
  const rejected = await rejectIfNotMainSite();
  if (rejected) return rejected;

  try {
    const body = await request.json();
    const domain = String(body?.domain ?? '');
    if (!(await findSiteByDomain(domain))) return noCache({ error: 'Domain not found' }, 404);
    await removeSiteDomain(domain);
    await unrouteDomain(domain);
    await syncRoutes();
    return noCache({ data: { domain } });
  } catch (error) {
    console.error('[DELETE /ycode/api/sites/domains]', error);
    return noCache({ error: error instanceof Error ? error.message : 'Failed to remove domain' }, 400);
  }
}
