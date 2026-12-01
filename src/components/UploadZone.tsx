"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

// Vercel rejects request bodies above 4.5 MB before our code sees them, so the UI checks
// first and says so plainly.
const UI_LIMIT = 4 * 1024 * 1024;

type Problem = { code: string; message: string };

export function UploadZone() {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [runLink, setRunLink] = useState<string | null>(null);

  const reset = () => {
    setProblems(null);
    setSummary(null);
    setRunLink(null);
  };

  async function upload(file: File) {
    reset();
    if (file.size > UI_LIMIT) {
      setProblems([{ code: "FILE_TOO_LARGE", message: `${file.name} is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is 4 MB — a guest list is usually a few kilobytes, so check you picked the right file.` }]);
      return;
    }
    if (!/\.(xlsx|xlsm|xls)$/i.test(file.name)) {
      setProblems([{ code: "NOT_AN_XLSX", message: `${file.name} doesn't look like an Excel workbook. Upload the .xlsx guest list.` }]);
      return;
    }
    setBusy(file.name);
    try {
      const fd = new FormData();
      fd.append("file", file, file.name);
      const res = await fetch("/api/run", { method: "POST", body: fd, headers: { accept: "application/json" } });
      const j = await res.json().catch(() => null);
      if (j?.ok && j.run_id) {
        router.push(`/run/${j.run_id}`);
        return;
      }
      if (j?.ok) {
        setSummary(j.message ?? "Processed, but the run could not be saved.");
        return;
      }
      setProblems((j?.errors as Problem[] | undefined) ?? [{ code: "UPLOAD_FAILED", message: `The upload failed (HTTP ${res.status}).` }]);
      setSummary(j?.message ? String(j.message).split(". ").slice(0, 2).join(". ") + "." : null);
      if (j?.run_id) setRunLink(`/run/${j.run_id}`);
    } catch {
      setProblems([{ code: "NETWORK", message: "Couldn't reach the server. Check your connection and try again." }]);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        onClick={() => input.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const f = e.dataTransfer.files?.[0];
          if (f) void upload(f);
        }}
        className={`flex min-h-[200px] cursor-pointer flex-col items-center justify-center rounded-[6px] border border-dashed px-6 py-10 text-center outline-none transition-colors focus-visible:border-basil ${
          over ? "border-basil bg-basil-tint" : "border-line-strong bg-surface hover:border-muted"
        }`}
      >
        <input
          ref={input}
          type="file"
          accept=".xlsx,.xlsm,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void upload(f);
            e.target.value = "";
          }}
        />
        {busy ? (
          <>
            <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-basil">Validating</div>
            <div className="mt-1 text-[15px] text-ink">{busy}</div>
          </>
        ) : (
          <>
            <div className="text-[15px] font-medium text-ink">Drop the guest list here</div>
            <div className="mt-1 text-muted">
              or <span className="text-basil underline decoration-basil/40 underline-offset-2">choose an .xlsx file</span> · up to 4 MB
            </div>
          </>
        )}
      </div>

      {problems && (
        <div className="mt-3 border-l-2 border-terracotta bg-surface px-4 py-3" role="alert">
          <div className="mb-1.5 text-[13px] font-medium text-terracotta">{summary ?? "Upload rejected. Nothing was sent to any guest."}</div>
          <ul className="space-y-1">
            {problems.map((p, i) => (
              <li key={i} className="flex gap-3 text-[12.5px]">
                <span className="w-[170px] shrink-0 font-mono text-[11px] text-terracotta">{p.code}</span>
                <span className="text-ink">{p.message}</span>
              </li>
            ))}
          </ul>
          {runLink && (
            <a href={runLink} className="mt-2 inline-block font-mono text-[11px] text-muted underline underline-offset-2">
              View this rejected upload →
            </a>
          )}
        </div>
      )}
      {!problems && summary && <div className="mt-3 text-muted">{summary}</div>}
    </div>
  );
}
