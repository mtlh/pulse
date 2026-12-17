import Link from 'next/link';

export type ProjectTab = 'traces' | 'hotspots';

export function ProjectTabs({ slug, active }: { slug: string; active: ProjectTab }) {
  return (
    <nav className="tabs" aria-label="Project views">
      <Link href={`/p/${slug}`} className={active === 'traces' ? 'tab tab-active' : 'tab'} aria-current={active === 'traces' ? 'page' : undefined}>
        Traces
      </Link>
      <Link
        href={`/p/${slug}/hotspots`}
        className={active === 'hotspots' ? 'tab tab-active' : 'tab'}
        aria-current={active === 'hotspots' ? 'page' : undefined}
      >
        Hotspots
      </Link>
    </nav>
  );
}
