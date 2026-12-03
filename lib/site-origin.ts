import 'server-only';

import { getTenantIdFromHeaders } from '@/lib/supabase-server';
import { getSitePrimaryDomain } from '@/lib/sites';

/**
 * Address options for `getSiteBaseUrl`. For a site (not the default one) the
 * base address is the site's own domain, and the deployment-wide address (the
 * editor's) is never used. Works inside cached functions too: the site comes
 * from the explicit tenant context there.
 */
export async function getSiteUrlContext(): Promise<{ primaryDomainUrl: string | null; isolated: boolean }> {
  const tenant = await getTenantIdFromHeaders();
  if (!tenant) return { primaryDomainUrl: null, isolated: false };
  const domain = await getSitePrimaryDomain(tenant);
  return { primaryDomainUrl: domain ? `https://${domain}` : null, isolated: true };
}
