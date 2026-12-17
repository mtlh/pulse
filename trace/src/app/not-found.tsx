import Link from 'next/link';
import { Shell } from '@/components/Shell';

export default function NotFound() {
  return (
    <Shell>
      <div className="login-wrap">
        <section className="card empty-card login-card">
          <h1>Not found</h1>
          <p className="muted">
            That project or trace does not exist in this instance. It may have been removed by retention, or the link
            may be mistyped.
          </p>
          <Link href="/" className="btn btn-primary">
            Back to projects
          </Link>
        </section>
      </div>
    </Shell>
  );
}
