import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { readConfig } from './config';
import { SESSION_COOKIE, verifyViewerSession } from './viewer-auth';

/** True when the request carries a valid viewer session cookie and a read token is configured. */
export async function isViewerAuthed(): Promise<boolean> {
  const config = readConfig();
  if (!config.readToken) return false;
  const store = await cookies();
  return verifyViewerSession(store.get(SESSION_COOKIE)?.value, config.readToken);
}

/** Server-component guard: redirect to /login unless the viewer session is valid. */
export async function requireViewer(nextPath: string): Promise<void> {
  if (!(await isViewerAuthed())) {
    redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  }
}
