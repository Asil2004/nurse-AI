const CAIL_URL = "https://www.cail-team.uz/";

export function CailFooter({ compact = false }: { compact?: boolean }) {
  const glassClasses =
    "group relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-white/80 bg-white/55 backdrop-blur-xl backdrop-saturate-150 shadow-[0_8px_24px_-4px_rgba(14,116,144,0.22),inset_0_1px_1px_rgba(255,255,255,0.95)] transition-all duration-300 hover:scale-105 hover:border-sky-200 hover:bg-white/75 hover:shadow-[0_12px_28px_-4px_rgba(14,165,233,0.3),inset_0_1px_2px_rgba(255,255,255,1)] active:scale-95";

  return (
    <a
      href={CAIL_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="CAIL — Compute and Artificial Intelligence Lab"
      title="CAIL"
      className={
        compact
          ? `${glassClasses} h-12 w-12 p-1.5`
          : `${glassClasses} fixed bottom-5 left-5 z-40 h-14 w-14 p-1.5`
      }
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 rounded-full bg-gradient-to-br from-white/80 via-white/10 to-sky-200/30"
      />
      <img
        src="/cail-logo.jpg"
        alt="CAIL"
        className={
          compact
            ? "relative z-10 h-8 w-8 object-contain mix-blend-multiply"
            : "relative z-10 h-10 w-10 object-contain mix-blend-multiply"
        }
      />
    </a>
  );
}
