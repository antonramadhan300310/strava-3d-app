'use client';

import { useEffect, useState } from 'react';
import AllmovaSplash from './AllmovaSplash';

/**
 * Server-rendered boot layer so the first paint of the static export is the
 * branded splash instead of a blank charcoal page. `AppShell` sets the ready
 * flag at module load, which also covers the case where the shell loads before
 * this component hydrates.
 */
export default function BootSplash() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const reveal = () => setReady(true);
    const browserWindow = window as Window & { __allmovaAppReady?: boolean };
    window.addEventListener('allmova:app-ready', reveal);
    if (browserWindow.__allmovaAppReady) reveal();
    // A bundle that fails before AppShell loads must not trap the user here.
    const timeout = window.setTimeout(reveal, 8000);
    return () => {
      window.removeEventListener('allmova:app-ready', reveal);
      window.clearTimeout(timeout);
    };
  }, []);

  return (
    <div
      aria-hidden={ready}
      className={`fixed inset-0 z-[10000] transition-opacity duration-300 ${
        ready ? 'pointer-events-none opacity-0' : 'opacity-100'
      }`}
    >
      <AllmovaSplash />
    </div>
  );
}
