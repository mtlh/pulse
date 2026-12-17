import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { HotspotsView, type HotspotFilterState } from '@/components/HotspotsView';
import { Shell } from '@/components/Shell';
import { aggregateOperations, aggregateRoutes } from '@/lib/aggregate';
import { getDb } from '@/lib/db';
import { stringParam, type SearchParams } from '@/lib/params';
import { getProjectBySlug } from '@/lib/projects';
import { getHotspotData, getTraceFilterOptions } from '@/lib/queries';
import { HOTSPOT_DEFAULT_RANGE, resolveRange } from '@/lib/ranges';
import { currentEpochMs } from '@/lib/time';
import { requireViewer } from '@/lib/viewer-session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Hotspots' };

const SLOWEST_LIMIT = 10;

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}

export default async function HotspotsPage({ params, searchParams }: PageProps) {
  const { slug } = await params;
  const sp = await searchParams;
  await requireViewer(`/p/${slug}/hotspots`);

  const db = getDb();
  const project = await getProjectBySlug(db, slug);
  if (!project) notFound();

  const nowMs = currentEpochMs();
  const range = resolveRange(stringParam(sp, 'range'), HOTSPOT_DEFAULT_RANGE, nowMs);
  const filters: HotspotFilterState = {
    range: range.key,
    route: stringParam(sp, 'route'),
    service: stringParam(sp, 'service'),
    environment: stringParam(sp, 'environment'),
  };

  const [data, options] = await Promise.all([
    getHotspotData(db, project.id, {
      sinceMs: range.sinceMs,
      untilMs: range.untilMs,
      route: filters.route,
      service: filters.service,
      environment: filters.environment,
    }),
    getTraceFilterOptions(db, project.id, range.sinceMs),
  ]);

  const operations = aggregateOperations(data.spans);
  const routes = aggregateRoutes(data.traces);
  const slowest = [...data.traces]
    .sort((a, b) => b.duration_ms - a.duration_ms || b.start_time_ms - a.start_time_ms || a.trace_id.localeCompare(b.trace_id))
    .slice(0, SLOWEST_LIMIT);

  return (
    <Shell authed>
      <HotspotsView
        project={project}
        filters={filters}
        rangeLabel={range.label}
        sinceMs={range.sinceMs}
        untilMs={range.untilMs}
        data={data}
        operations={operations}
        routes={routes}
        slowest={slowest}
        options={options}
        nowMs={nowMs}
      />
    </Shell>
  );
}
