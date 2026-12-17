import { getDb } from '@/lib/db';
import { getIngestRateLimiter, handleIngest } from '@/lib/ingest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** OTLP/HTTP JSON trace ingest endpoint (POST only). */
export async function POST(req: Request): Promise<Response> {
  return handleIngest(req, { client: getDb(), rateLimiter: getIngestRateLimiter() });
}

export function GET(): Response {
  return new Response(
    JSON.stringify({
      error: 'Use POST /v1/traces with an OTLP/HTTP JSON trace payload and "Authorization: Bearer <project-ingest-key>".',
    }),
    { status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' } },
  );
}
