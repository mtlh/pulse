'use client';

import { useEffect, useRef, useState } from 'react';

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timer.current !== undefined) window.clearTimeout(timer.current);
    };
  }, []);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timer.current !== undefined) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be blocked by permissions or plain HTTP; ignore silently.
    }
  }

  return (
    <button type="button" className="btn btn-small" onClick={handleCopy} aria-label={`Copy ${label.toLowerCase()}`}>
      {copied ? 'Copied' : label}
    </button>
  );
}
