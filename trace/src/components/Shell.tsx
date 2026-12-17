import Link from 'next/link';
import type { ReactNode } from 'react';

export function BrandMark() {
  return (
    <svg className="brand-mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
      <rect x="1" y="1" width="24" height="24" rx="7" fill="currentColor" opacity="0.14" />
      <path
        d="M4 14h4l2.2-6.5 3.4 11 2.6-8 1.6 3.5H22"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Shell({ children, authed = false }: { children: ReactNode; authed?: boolean }) {
  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <Link href="/" className="brand">
            <BrandMark />
            <span className="brand-name">pulse-trace</span>
          </Link>
          {authed && (
            <nav className="topnav" aria-label="Main">
              <Link href="/" className="topnav-link">
                Projects
              </Link>
              <form action="/api/auth/logout" method="post">
                <button type="submit" className="btn btn-ghost btn-small">
                  Sign out
                </button>
              </form>
            </nav>
          )}
        </div>
      </header>
      <main className="container">{children}</main>
      <footer className="footer">
        <span>pulse-trace · personal OTLP trace sink + hotspot viewer</span>
        <span className="footer-muted">OTLP/HTTP JSON · /v1/traces</span>
      </footer>
    </div>
  );
}
