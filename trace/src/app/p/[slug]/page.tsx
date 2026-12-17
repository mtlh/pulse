import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Shell } from '@/components/Shell';
import { TraceListView, type TraceListFilterState } from '@/components/TraceListView';
import { getDb } from '@/lib/db';
import { intParam, numberParam, stringParam, type SearchParams } from '@/lib/params';
import { getProjectBySlug } from '@/lib/projects';
import {
  DEFAULT_PAGE_SIZE,
  getTraceFilterOptions,
  listTraces,
  type TraceStatusFilter,
} from '@/lib/queries';
import { resolveRange, TRACE_LIST_DEFAULT_RANGE } from '@/lib/ranges';
import { currentEpochMs } from '@/lib/time';
import { requireViewer } from '@/lib/viewer-session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Traces' };

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}

export default async function ProjectTracesPage({ params, searchParams }: PageProps) {
  const { slug } = await params;
  const sp = await searchParams;
  await requireViewer(`/p/${slug}`);

  const db = getDb();
  const project = await getProjectBySlug(db, slug);
  if (!project) notFound();

  const nowMs = currentEpochMs();
  const range = resolveRange(stringParam(sp, 'range'), TRACE_LIST_DEFAULT_RANGE, nowMs);
  const statusRaw = stringParam(sp, 'status');
  const status: TraceStatusFilter = statusRaw === 'error' || statusRaw === 'ok' ? statusRaw : 'any';
  const filters: TraceListFilterState = {
    service: stringParam(sp, 'service'),
    route: stringParam(sp, 'route'),
    environment: stringParam(sp, 'environment'),
    status,
    range: range.key,
    minDurationMs: numberParam(sp, 'minDuration'),
  };
  const page = intParam(sp, 'page', 1, 100_000) ?? 1;

  const [result, options] = await Promise.all([
    listTraces(db, project.id, {
      service: filters.service,
      route: filters.route,
      environment: filters.environment,
      status: filters.status,
      sinceMs: range.sinceMs,
      untilMs: range.untilMs,
      minDurationMs: filters.minDurationMs,
      page,
      pageSize: DEFAULT_PAGE_SIZE,
    }),
    getTraceFilterOptions(db, project.id, range.sinceMs),
  ]);

  return (
    <Shell authed>
      <TraceListView
        project={project}
        filters={filters}
        result={result}
        options={options}
        rangeLabel={range.label}
        nowMs={nowMs}
      />
    </Shell>
  );
}
