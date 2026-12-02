import 'server-only';

import { unstable_cache } from 'next/cache';
import { getTenantIdFromHeaders, runWithTenantId } from '@/lib/supabase-server';
import {
  ALL_PAGES_TAG,
  GLOBAL_SETTINGS_TAG,
  buildAllPagesTag,
  buildGlobalSettingsTag,
  buildRedirectsTag,
} from '@/lib/cache-tags';

/**
 * Drop-in replacement for `unstable_cache` that keeps each site's cache separate.
 *
 * Next's data cache is keyed by the key parts only, so two sites rendering the
 * same path would share one entry. For a site (tenant) this wrapper:
 * - adds the site to the cache key,
 * - maps the shared tags to the site's own tags, so publishing one site never
 *   purges another (same builders `cacheService` uses to purge),
 * - runs the callback inside the site's context, because request headers are
 *   not readable inside a cached function.
 * The default site keeps the original key and tags.
 */
export function tenantCache<Args extends unknown[], Result>(
  fn: (...args: Args) => Promise<Result>,
  keyParts: string[],
  options: { tags?: string[]; revalidate?: number | false } = {}
): (...args: Args) => Promise<Result> {
  return async (...args: Args): Promise<Result> => {
    const tenant = await getTenantIdFromHeaders();

    if (!tenant) {
      return unstable_cache(fn, keyParts, options)(...args);
    }

    const tags = (options.tags ?? []).map((tag) => scopeTag(tag, tenant));

    return unstable_cache(
      () => runWithTenantId(tenant, () => fn(...args)),
      [...keyParts, `tenant:${tenant}`, JSON.stringify(args)],
      { ...options, tags }
    )();
  };
}

function scopeTag(tag: string, tenant: string): string {
  // Already scoped to a site by the caller (cache-tags builders)
  if (tag.startsWith('tenant-') || tag.startsWith('t-')) return tag;
  if (tag === ALL_PAGES_TAG) return buildAllPagesTag(tenant);
  if (tag === GLOBAL_SETTINGS_TAG) return buildGlobalSettingsTag(tenant);
  if (tag === 'redirects') return buildRedirectsTag(tenant);
  if (tag.startsWith('route-')) return `t-${tenant}-${tag}`;
  return `t-${tenant}-${tag}`;
}
