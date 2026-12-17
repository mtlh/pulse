import { getDb } from '@/lib/db';
import { handleRetention } from '@/lib/retention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Admin retention run. Protected by PULSE_TRACE_ADMIN_TOKEN (or Vercel CRON_SECRET). */
export async function GET(req: Request): Promise<Response> {
  return handleRetention(req, { client: getDb() });
}

export async function POST(req: Request): Promise<Response> {
  return handleRetention(req, { client: getDb() });
}
