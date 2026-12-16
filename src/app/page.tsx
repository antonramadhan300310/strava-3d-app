'use client';

import dynamic from 'next/dynamic';
import AllmovaSplash from '@/components/AllmovaSplash';

const AppShell = dynamic(() => import('@/components/AppShell'), {
  ssr: false,
  loading: () => <AllmovaSplash />,
});

export default function Home() {
  return <AppShell />;
}
