import AllmovaLogo from './AllmovaLogo';

type Props = {
  /** Indonesian status line shown under the logo. */
  message?: string;
};

/** Branded loading screen for the web boot and the auth session restore. */
export default function AllmovaSplash({ message = 'Memuat ALLMOVA…' }: Props) {
  return (
    <main
      role="status"
      aria-live="polite"
      className="relative flex h-dvh w-full flex-col items-center justify-center overflow-hidden bg-[#0D1112] text-slate-100"
    >
      <div
        aria-hidden
        className="pointer-events-none absolute -top-24 left-1/2 h-72 w-72 -translate-x-1/2 rounded-full bg-[#B9F51E]/20 blur-3xl"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute bottom-0 right-0 h-64 w-64 translate-x-1/3 translate-y-1/3 rounded-full bg-[#69D900]/10 blur-3xl"
      />

      <div className="relative flex flex-col items-center gap-5 px-6">
        <AllmovaLogo variant="full" className="h-24 w-auto max-w-[17rem]" />
        <div className="h-[3px] w-32 overflow-hidden rounded-full bg-white/10">
          <div className="allmova-splash-bar h-full w-2/5 rounded-full bg-[#B9F51E]" />
        </div>
        <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-slate-400">
          {message}
        </p>
      </div>
    </main>
  );
}
