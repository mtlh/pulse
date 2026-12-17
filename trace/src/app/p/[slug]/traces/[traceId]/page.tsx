import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Shell } from '@/components/Shell';
import { TraceDetailView } from '@/components/TraceDetailView';
import { buildWaterfall, rankTraceHotspots, type HotspotSort } from '@/lib/aggregate';
import { getDb } from '@/lib/db';
import { stringParam, type SearchParams } from '@/lib/params';
import { getProjectBySlug } from '@/lib/projects';
import { getTraceDetail } from '@/lib/queries';
import { currentEpochMs } from '@/lib/time';
import { requireViewer } from '@/lib/viewer-session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Trace' };

interface PageProps {
  params: Promise<{ slug: string; traceId: string }>;
  searchParams: Promise<SearchParams>;
}

export default async function TraceDetailPage({ params, searchParams }: PageProps) {
  const { slug, traceId } = await params;
  const sp = await searchParams;
  await requireViewer(`/p/${slug}/traces/${traceId}`);

  const db = getDb();
  const project = await getProjectBySlug(db, slug);
  if (!project) notFound();

  const detail = await getTraceDetail(db, project.id, traceId.toLowerCase());
  if (!detail) notFound();

  const sortBy: HotspotSort = stringParam(sp, 'sort') === 'total' ? 'total' : 'self';
  const waterfall = buildWaterfall(detail.spans);
  const hotspots = rankTraceHotspots(detail.spans, waterfall.traceDurationMs, sortBy);

  return (
    <Shell authed>
      <TraceDetailView
        project={project}
        trace={detail.trace}
        spans={detail.spans}
        waterfall={waterfall}
        hotspots={hotspots}
        sortBy={sortBy}
        nowMs={currentEpochMs()}
      />
    </Shell>
  );
}
