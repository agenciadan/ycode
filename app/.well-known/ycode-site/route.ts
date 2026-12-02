import { NextResponse } from 'next/server';
import { getTenantIdFromHeaders } from '@/lib/supabase-server';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * GET /.well-known/ycode-site — public. Tells which site answers on this host,
 * so the sites panel can confirm a custom domain reaches the right site.
 */
export async function GET() {
  const tenant = await getTenantIdFromHeaders();
  return NextResponse.json(
    { ycode: true, site: tenant ?? 'public' },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
