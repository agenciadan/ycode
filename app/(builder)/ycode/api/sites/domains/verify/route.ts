import { noCache } from '@/lib/api-response';
import { getTenantIdFromHeaders } from '@/lib/supabase-server';
import { verifyDomain } from '@/lib/site-domains';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * POST /ycode/api/sites/domains/verify — check a domain (DNS, route, SSL) and
 * connect it once DNS points here. Body: { domain, force? }.
 * `force` connects even when the DNS check fails (for example behind a CDN proxy).
 */
export async function POST(request: Request) {
  if (await getTenantIdFromHeaders()) {
    return noCache({ error: 'Sites are managed from the main site' }, 403);
  }

  try {
    const body = await request.json();
    const status = await verifyDomain(String(body?.domain ?? ''), { force: body?.force === true });
    return noCache({ data: status });
  } catch (error) {
    console.error('[POST /ycode/api/sites/domains/verify]', error);
    return noCache({ error: error instanceof Error ? error.message : 'Failed to verify domain' }, 400);
  }
}
