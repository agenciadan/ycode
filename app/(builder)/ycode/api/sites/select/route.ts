import { NextResponse } from 'next/server';
import { noCache } from '@/lib/api-response';
import { SITE_COOKIE, isRegisteredSite } from '@/lib/sites';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * POST /ycode/api/sites/select — choose the site the editor works on.
 * Body: { schema_name: string | null } (null = the main site).
 * Authentication is enforced by the proxy.
 */
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const schema: string | null = body?.schema_name ? String(body.schema_name) : null;

  if (schema && !(await isRegisteredSite(schema))) {
    return noCache({ error: 'Site not found' }, 404);
  }

  const response = NextResponse.json({ data: { schema_name: schema } });
  if (schema) {
    response.cookies.set(SITE_COOKIE, schema, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
    });
  } else {
    response.cookies.delete(SITE_COOKIE);
  }
  return response;
}
