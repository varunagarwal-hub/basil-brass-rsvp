"use client";
// The report block — the product's actual deliverable — rendered as a receipt. The text is
// byte-identical to the host's email body and /api/run/:id/report.txt.
import { useState } from "react";

export function Receipt({ report, eventId, eventName, final, reportUrl }: { report: string; eventId: string | null; eventName: string | null; final: boolean; reportUrl: string | null }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };
  return (
    <figure className="receipt mb-2">
      <header className="flex items-start justify-between gap-3 border-b border-dashed border-line px-4 pb-2.5 pt-3">
        <div>
          <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted">{final ? "Final headcount" : "Provisional — window open"}</div>
          <div className="mt-0.5 font-serif text-[17px] leading-tight text-ink">{eventName ?? "—"}</div>
          <div className="font-mono text-[11px] text-muted">[{eventId ?? "—"}]</div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
          {reportUrl && (
            <a href={reportUrl} className="rounded-[3px] border border-line px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-muted hover:border-line-strong hover:text-ink">
              .txt
            </a>
          )}
          <button type="button" onClick={copy} className="rounded-[3px] border border-line px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-muted hover:border-line-strong hover:text-ink" aria-live="polite">
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </header>
      <pre className="overflow-x-auto px-4 pb-5 pt-3 font-mono text-[12px] leading-[1.55] text-ink">{report || " "}</pre>
    </figure>
  );
}
