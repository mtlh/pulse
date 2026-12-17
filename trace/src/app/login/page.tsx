import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { BrandMark, Shell } from '@/components/Shell';
import { readConfig } from '@/lib/config';
import { stringParam, type SearchParams } from '@/lib/params';
import { safeNextPath } from '@/lib/viewer-auth';
import { isViewerAuthed } from '@/lib/viewer-session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Sign in' };

interface PageProps {
  searchParams: Promise<SearchParams>;
}

export default async function LoginPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const config = readConfig();
  const next = safeNextPath(stringParam(sp, 'next', 500));
  const error = stringParam(sp, 'error');

  if (config.readToken && (await isViewerAuthed())) {
    redirect(next);
  }

  return (
    <Shell>
      <div className="login-wrap">
        <section className="card login-card">
          <div>
            <div className="login-brand">
              <BrandMark />
              <span>pulse-trace</span>
            </div>
            <h1>Sign in to the viewer</h1>
            <p className="page-sub">This is a private trace viewer. Enter the shared read token to continue.</p>
          </div>

          {!config.readToken ? (
            <div className="login-error">
              <strong>Viewer is locked.</strong> <code>PULSE_TRACE_READ_TOKEN</code> is not configured on the server. Set
              it in <code>.env.local</code> (or your host&apos;s environment variables) and restart. Until then the
              viewer fails closed.
            </div>
          ) : (
            <>
              {(error === 'invalid' || error === 'unconfigured') && (
                <div className="login-error" role="alert">
                  {error === 'invalid'
                    ? 'That read token is not correct. Check PULSE_TRACE_READ_TOKEN and try again.'
                    : 'The viewer is not configured yet. Set PULSE_TRACE_READ_TOKEN and restart.'}
                </div>
              )}
              <form method="post" action="/api/auth/login" className="login-form">
                <input type="hidden" name="next" value={next} />
                <label className="field">
                  <span>Read token</span>
                  <input
                    type="password"
                    name="password"
                    autoComplete="current-password"
                    autoFocus
                    required
                    placeholder="PULSE_TRACE_READ_TOKEN"
                  />
                </label>
                <button type="submit" className="btn btn-primary">
                  Unlock viewer
                </button>
              </form>
              <p className="hint">
                Sessions last 30 days and are invalidated when the read token changes. Project ingest keys are separate
                and only work on <code>POST /v1/traces</code>.
              </p>
            </>
          )}
        </section>
      </div>
    </Shell>
  );
}
