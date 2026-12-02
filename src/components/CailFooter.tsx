import { ExternalLink } from "lucide-react";

const CAIL_URL = "https://www.cail-team.uz/";

export function CailFooter({ compact = false }: { compact?: boolean }) {
  const badge = (
    <a
      href={CAIL_URL}
      target="_blank"
      rel="noopener noreferrer"
      title="CAIL — Compute and Artificial Intelligence Lab (cail-team.uz)"
      className={`group inline-flex items-center gap-2.5 rounded-2xl border border-slate-200/90 bg-white/90 shadow-sm backdrop-blur transition-all hover:-translate-y-0.5 hover:border-sky-300 hover:shadow-md ${
        compact ? "px-3 py-1.5" : "px-4 py-2"
      }`}
    >
      <span className="text-[11px] font-medium tracking-wide text-slate-500 group-hover:text-slate-700">
        This project by
      </span>
      <img
        src="/cail-logo.jpg"
        alt="CAIL — Compute and Artificial Intelligence Lab"
        className={`rounded-md bg-white object-contain border border-slate-100 ${
          compact ? "h-7 w-7 p-0.5" : "h-8 w-8 p-0.5"
        }`}
      />
      <span className="text-xs font-bold tracking-tight text-slate-800 group-hover:text-sky-700">
        CAIL
      </span>
      <span className="hidden sm:inline-block rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500 group-hover:bg-sky-50 group-hover:text-sky-700">
        cail-team.uz
      </span>
      <ExternalLink className="h-3.5 w-3.5 text-slate-400 transition-colors group-hover:text-sky-600" />
    </a>
  );

  if (compact) return badge;

  return (
    <footer className="w-full py-4 px-4 flex justify-center">
      {badge}
    </footer>
  );
}
