import Link from 'next/link';
import type { ProjectStats } from '@/lib/queries';
import { formatCount, formatDuration, formatRatioPercent } from '@/lib/format';

export function ProjectsView({ stats }: { stats: ProjectStats[] }) {
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Projects</h1>
          <p className="page-sub">Trace health across your apps over the last 24 hours.</p>
        </div>
      </div>

      {stats.length === 0 ? (
        <section className="card empty-card">
          <div className="empty-illustration" aria-hidden="true">
            ∿
          </div>
          <h2>No projects yet</h2>
          <p>
            Add a project and mint its first ingest key. The key is printed once and only its SHA-256 hash is stored.
          </p>
          <pre className="code-block">
            <code>npm run seed -- --slug olantis --name &quot;Olantis&quot;</code>
          </pre>
          <p className="muted">
            Then send a sample export with <code>npm run post-fixture -- --key &lt;project-ingest-key&gt;</code> or point an
            OpenTelemetry exporter at <code>POST /v1/traces</code>.
          </p>
        </section>
      ) : (
        <div className="project-grid">
          {stats.map((stat) => {
            const { project } = stat;
            const hasErrors = stat.errorCount > 0;
            return (
              <section className="card project-card" key={project.id}>
                <div className="project-card-head">
                  <div>
                    <h2 className="project-name">{project.name}</h2>
                    <code className="slug">{project.slug}</code>
                  </div>
                  <span className={`badge ${hasErrors ? 'badge-error' : 'badge-ok'}`}>
                    {stat.traceCount === 0 ? 'No traffic' : hasErrors ? `${stat.errorCount} error${stat.errorCount === 1 ? '' : 's'}` : 'Healthy'}
                  </span>
                </div>
                <dl className="metric-row">
                  <div className="metric">
                    <dt>Traces (24h)</dt>
                    <dd>
                      {stat.traceCount === 0 ? '0' : stat.sampled ? `${formatCount(stat.traceCount)}+` : formatCount(stat.traceCount)}
                    </dd>
                  </div>
                  <div className="metric">
                    <dt>Error rate</dt>
                    <dd className={hasErrors ? 'text-error' : undefined}>{formatRatioPercent(stat.errorRate)}</dd>
                  </div>
                  <div className="metric">
                    <dt>p95 duration</dt>
                    <dd>{formatDuration(stat.p95DurationMs)}</dd>
                  </div>
                </dl>
                {stat.sampled && (
                  <p className="hint">
                    Stats sampled from the latest {formatCount(stat.sampleLimit)} traces in the last 24 hours.
                  </p>
                )}
                <div className="card-actions">
                  <Link href={`/p/${project.slug}`} className="btn btn-primary">
                    View traces
                  </Link>
                  <Link href={`/p/${project.slug}/hotspots`} className="btn">
                    Hotspots
                  </Link>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {stats.length > 0 && (
        <section className="card setup-card">
          <h3>Send traces</h3>
          <p className="muted">
            Point an OTLP/HTTP JSON exporter at <code>POST /v1/traces</code> with{' '}
            <code>Authorization: Bearer &lt;project-ingest-key&gt;</code>. Need another key?{' '}
            <code>npm run seed -- --slug &lt;slug&gt; --name &quot;&lt;name&gt;&quot;</code>
          </p>
          <pre className="code-block">
            <code>npm run post-fixture -- --key &lt;project-ingest-key&gt;</code>
          </pre>
        </section>
      )}
    </div>
  );
}
