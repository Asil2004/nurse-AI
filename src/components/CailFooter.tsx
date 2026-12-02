const CAIL_URL = "https://www.cail-team.uz/";

export function CailFooter({ compact = false }: { compact?: boolean }) {
  const badge = (
    <a
      href={CAIL_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="CAIL — Compute and Artificial Intelligence Lab"
      className={`group inline-flex items-center gap-2.5 rounded-2xl border border-slate-200/90 bg-white/95 shadow-sm backdrop-blur transition-all hover:-translate-y-0.5 hover:border-sky-300 hover:shadow-md ${
        compact ? "px-3 py-1.5" : "px-4 py-2"
      }`}
    >
      <span className="text-[11px] font-medium tracking-wide text-slate-500 group-hover:text-slate-700">
        Project by
      </span>
      <img
        src="/cail-logo.jpg"
        alt="CAIL — Compute and Artificial Intelligence Lab"
        className={`w-auto rounded-md object-contain ${
          compact ? "h-9" : "h-11 sm:h-12"
        }`}
      />
    </a>
  );

  if (compact) return badge;

  return (
    <footer className="w-full py-4 px-4 flex justify-center">
      {badge}
    </footer>
  );
}
