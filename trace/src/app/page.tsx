import { ProjectsView } from '@/components/ProjectsView';
import { Shell } from '@/components/Shell';
import { getDb } from '@/lib/db';
import { listProjectsWithStats } from '@/lib/queries';
import { currentEpochMs } from '@/lib/time';
import { requireViewer } from '@/lib/viewer-session';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  await requireViewer('/');
  const stats = await listProjectsWithStats(getDb(), { nowMs: currentEpochMs() });
  return (
    <Shell authed>
      <ProjectsView stats={stats} />
    </Shell>
  );
}
