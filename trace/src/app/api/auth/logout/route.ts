import { handleLogout } from '@/lib/viewer-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  return handleLogout(req);
}
