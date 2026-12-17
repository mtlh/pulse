import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { handleIngest, type IngestHandlerDeps } from '@/lib/ingest';
import { migrate } from '@/lib/migrations';
import { seedProjectWithKey, type SeedProjectResult } from '@/lib/projects';

export const T0 = 1_700_000_000_000; // 2023-11-14T22:13:20.000Z, fixed epoch ms for deterministic tests

/** Fresh in-memory libSQL database with all migrations applied. */
export async function createTestDb(): Promise<Client> {
  const client = createClient({ url: ':memory:' });
  await migrate(client);
  return client;
}

export function traceHex(n: number): string {
  return n.toString(16).padStart(32, '0');
}

export function spanHex(n: number): string {
  return n.toString(16).padStart(16, '0');
}

/** ms timestamp (relative to T0 by default) -> nanosecond string. */
export function nsAt(offsetMs: number, baseMs: number = T0): string {
  return (BigInt(Math.round(baseMs + offsetMs)) * 1_000_000n).toString();
}

export const str = (value: string) => ({ stringValue: value });
export const int = (value: number | string) => ({ intValue: String(value) });
export const dbl = (value: number) => ({ doubleValue: value });
export const bool = (value: boolean) => ({ boolValue: value });
export const attrs = (record: Record<string, unknown>) =>
  Object.entries(record).map(([key, value]) => ({ key, value }));

export interface RawSpanOptions {
  trace?: string;
  id?: string;
  parent?: string;
  name?: string;
  kind?: number | string;
  startMs?: number;
  durationMs?: number;
  startNano?: string | number;
  endNano?: string | number;
  attributes?: unknown;
  status?: unknown;
  baseMs?: number;
}

export function rawSpan(options: RawSpanOptions = {}): Record<string, unknown> {
  const baseMs = options.baseMs ?? T0;
  const startMs = options.startMs ?? 0;
  const durationMs = options.durationMs ?? 10;
  const span: Record<string, unknown> = {
    traceId: options.trace ?? traceHex(1),
    spanId: options.id ?? spanHex(1),
    name: options.name ?? 'span',
    kind: options.kind ?? 1,
    startTimeUnixNano: options.startNano ?? nsAt(startMs, baseMs),
    endTimeUnixNano: options.endNano ?? nsAt(startMs + durationMs, baseMs),
  };
  if (options.parent !== undefined) span.parentSpanId = options.parent;
  if (options.attributes !== undefined) span.attributes = options.attributes;
  if (options.status !== undefined) span.status = options.status;
  return span;
}

export interface RawResourceOptions {
  service?: string;
  env?: string;
  version?: string;
  resourceAttributes?: Record<string, unknown>;
  spans: Record<string, unknown>[];
}

export function otlpPayload(resources: RawResourceOptions[]): Record<string, unknown> {
  return {
    resourceSpans: resources.map((resource) => {
      const resourceAttrs: Record<string, unknown> = { ...(resource.resourceAttributes ?? {}) };
      if (resource.service !== undefined) resourceAttrs['service.name'] = str(resource.service);
      if (resource.env !== undefined) resourceAttrs['deployment.environment'] = str(resource.env);
      if (resource.version !== undefined) resourceAttrs['service.version'] = str(resource.version);
      return {
        resource: { attributes: attrs(resourceAttrs) },
        scopeSpans: [{ scope: { name: 'test' }, spans: resource.spans }],
      };
    }),
  };
}

export interface PostOptions {
  key?: string | null;
  contentType?: string | null;
  body?: BodyInit | null;
  headers?: Record<string, string>;
  nowMs?: number;
  deps?: Partial<Omit<IngestHandlerDeps, 'client'>>;
}

export async function postTraces(client: Client, payload: unknown, options: PostOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.key !== null) headers.set('authorization', `Bearer ${options.key ?? 'missing-key'}`);
  if (options.contentType !== null) headers.set('content-type', options.contentType ?? 'application/json');
  const body = options.body !== undefined ? options.body : JSON.stringify(payload);
  const request = new Request('http://localhost:3000/v1/traces', { method: 'POST', headers, body });
  return handleIngest(request, {
    client,
    now: options.nowMs !== undefined ? () => options.nowMs as number : undefined,
    ...options.deps,
  });
}

export async function seedProject(client: Client, slug = 'olantis', name?: string, now = T0): Promise<SeedProjectResult> {
  return seedProjectWithKey(client, { slug, name: name ?? slug.charAt(0).toUpperCase() + slug.slice(1), now });
}

export function loadFixture(): Record<string, unknown> {
  const file = path.resolve(process.cwd(), 'fixtures', 'sample-otlp.json');
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

/** Count rows helper. */
export async function scalar(client: Client, sql: string, args: Array<string | number | null> = []): Promise<number> {
  const result = await client.execute({ sql, args });
  return Number(result.rows[0]?.n ?? 0);
}

export async function rowCounts(client: Client, projectId: string): Promise<{ traces: number; spans: number }> {
  return {
    traces: await scalar(client, 'SELECT COUNT(*) AS n FROM traces WHERE project_id = ?', [projectId]),
    spans: await scalar(client, 'SELECT COUNT(*) AS n FROM spans WHERE project_id = ?', [projectId]),
  };
}
