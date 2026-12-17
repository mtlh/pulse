'use client';

import { useEffect } from 'react';

/**
 * Waterfall rows are native <details> elements with ids like `span-<spanId>`.
 * Hotspot rows link to those anchors; opening the matching <details> makes the
 * jump land directly on the span's attributes and timings.
 */
export function HashOpenDetails() {
  useEffect(() => {
    function openFromHash() {
      const raw = window.location.hash.slice(1);
      if (!raw) return;
      let id = raw;
      try {
        id = decodeURIComponent(raw);
      } catch {
        // Keep the raw fragment.
      }
      const el = document.getElementById(id);
      if (el instanceof HTMLDetailsElement) {
        el.open = true;
        el.scrollIntoView({ block: 'nearest' });
      }
    }
    openFromHash();
    window.addEventListener('hashchange', openFromHash);
    return () => window.removeEventListener('hashchange', openFromHash);
  }, []);

  return null;
}
