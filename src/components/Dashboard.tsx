"use client";
// Live run dashboard. Motion only ever confirms a change of state, and every animation runs
// inside gsap.matchMedia("(prefers-reduced-motion: no-preference)").
import gsap from "gsap";
import { useGSAP } from "@gsap/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Activity, ActivityGuest } from "@/lib/activity";
import { Receipt } from "./Receipt";
import { Label, STATUS_TINT, Status, StatusDot, Wordmark, dietLabel, fmtDateTime, fmtTime, relative } from "./ui";

gsap.registerPlugin(useGSAP);

const MOTION = "(prefers-reduced-motion: no-preference)";

// ---------------------------------------------------------------------------
// Motion primitives

function CountUp({ value, className }: { value: number; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef(value);
  useGSAP(
    () => {
      const from = prev.current;
      prev.current = value;
      if (from === value || !ref.current) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION, () => {
        const o = { v: from };
        gsap.to(o, {
          v: value,
          duration: 0.6,
          ease: "power2.out",
          onUpdate: () => {
            if (ref.current) ref.current.textContent = String(Math.round(o.v));
          },
          onComplete: () => {
            if (ref.current) ref.current.textContent = String(value);
          },
        });
      });
      return () => mm.revert();
    },
    { dependencies: [value] },
  );
  return (
    <span ref={ref} className={className}>
      {value}
    </span>
  );
}

function SeatMeter({ seated, capacity, waitlisted }: { seated: number; capacity: number; waitlisted: number }) {
  const bar = useRef<HTMLDivElement>(null);
  const pct = capacity > 0 ? Math.min(100, (seated / capacity) * 100) : 0;
  const prev = useRef(pct);
  useGSAP(
    () => {
      const from = prev.current;
      prev.current = pct;
      if (from === pct || !bar.current) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION, () => {
        gsap.fromTo(bar.current, { width: `${from}%` }, { width: `${pct}%`, duration: 0.4, ease: "power2.out" });
      });
      return () => mm.revert();
    },
    { dependencies: [pct] },
  );
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <Label>Seats</Label>
        <span className="tabular font-mono text-[12px] text-ink">
          {seated}
          <span className="text-muted"> / {capacity}</span>
        </span>
      </div>
      <div className="mt-1.5 h-[4px] w-full overflow-hidden rounded-full bg-line">
        <div ref={bar} className="h-full rounded-full bg-basil" style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10.5px] text-muted">
        <span>{capacity - seated >= 0 ? `${capacity - seated} free` : ""}</span>
        <span className={waitlisted > 0 ? "text-brass" : ""}>{waitlisted} waitlisted</span>
      </div>
    </div>
  );
}

function LiveDot() {
  const ref = useRef<HTMLSpanElement>(null);
  useGSAP(() => {
    const mm = gsap.matchMedia();
    mm.add(MOTION, () => {
      gsap.to(ref.current, { opacity: 0.3, duration: 1.2, repeat: -1, yoyo: true, ease: "sine.inOut" });
    });
    return () => mm.revert();
  });
  return <span ref={ref} aria-hidden className="inline-block size-[7px] rounded-full bg-basil" />;
}

// ---------------------------------------------------------------------------
// Pieces

function Countdown({ closesAt, now, status, closedAt }: { closesAt: string | null; now: number; status: string; closedAt: string | null }) {
  if (status === "INVALID") return null;
  if (status === "CLOSED" || !closesAt) {
    return (
      <div>
        <Label>Window</Label>
        <div className="mt-1 font-mono text-[13px] text-ink">Closed {fmtTime(closedAt ?? closesAt, false)} IST</div>
      </div>
    );
  }
  const ms = Math.max(0, new Date(closesAt).getTime() - now);
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return (
    <div>
      <div className="flex items-center gap-2">
        <LiveDot />
        <Label>Live · closes in</Label>
      </div>
      <div className="tabular mt-1 font-mono text-[22px] leading-none text-ink">
        {String(m).padStart(2, "0")}:{String(s).padStart(2, "0")}
      </div>
      <div className="mt-1 font-mono text-[10.5px] text-muted">at {fmtTime(closesAt, false)} IST</div>
    </div>
  );
}

const OUT_CHIP: Record<string, { label: string; cls: string }> = {
  sent: { label: "Sent", cls: "bg-basil-tint text-basil border-transparent" },
  pending: { label: "Queued", cls: "border-line-strong text-muted" },
  sending: { label: "Sending", cls: "border-line-strong text-muted" },
  simulated: { label: "Simulated", cls: "border-dashed border-noreply text-muted" },
  throttled: { label: "Throttled", cls: "bg-brass-tint text-brass border-transparent" },
  failed: { label: "Failed", cls: "bg-terracotta-tint text-terracotta border-transparent" },
  capped: { label: "Capped", cls: "bg-terracotta-tint text-terracotta border-transparent" },
  unknown: { label: "Unknown", cls: "border-terracotta/50 text-terracotta" },
  cancelled: { label: "Cancelled", cls: "border-line-strong text-faint line-through decoration-faint/60" },
};

const INTENT_COLOR: Record<string, string> = {
  ATTENDING: "text-basil",
  DECLINED: "text-declined",
  UNCLEAR: "text-brass",
  OPT_OUT: "text-terracotta",
};

function Chip({ label, cls, title }: { label: string; cls: string; title?: string }) {
  return (
    <span title={title} className={`inline-block rounded-[3px] border px-1.5 py-px font-mono text-[9.5px] uppercase tracking-[0.06em] ${cls}`}>
      {label}
    </span>
  );
}

type LogRow =
  | { key: string; at: string | null; dir: "out"; kind: string; who: string; subject: string; status: string; reason: string | null; error: string | null; guest_id: string | null }
  | { key: string; at: string | null; dir: "in"; who: string; text: string; intent: string | null; source: string | null; conf: number | null; outcome: string | null; guest_id: string | null; origin: string; match: string | null };

function ActivityLog({ rows }: { rows: LogRow[] }) {
  const box = useRef<HTMLDivElement>(null);
  const seen = useRef<Set<string> | null>(null);
  useGSAP(
    () => {
      const keys = rows.map((r) => r.key);
      if (seen.current === null) {
        seen.current = new Set(keys);
        return;
      }
      const fresh = keys.filter((k) => !seen.current!.has(k));
      fresh.forEach((k) => seen.current!.add(k));
      if (fresh.length === 0 || !box.current) return;
      const els = fresh.map((k) => box.current!.querySelector(`[data-key="${k}"]`)).filter(Boolean);
      const mm = gsap.matchMedia();
      mm.add(MOTION, () => {
        gsap.from(els, { y: 8, opacity: 0, duration: 0.3, ease: "power2.out", stagger: 0.03 });
      });
      return () => mm.revert();
    },
    { dependencies: [rows.map((r) => r.key).join("|")], scope: box },
  );

  if (rows.length === 0) return <p className="border-y border-line py-4 text-muted">No email activity yet.</p>;
  return (
    <div ref={box} className="border-t border-line">
      {rows.map((r) => (
        <div key={r.key} data-key={r.key} className="grid grid-cols-[60px_44px_minmax(0,200px)_minmax(0,1fr)_80px] items-baseline gap-x-3 border-b border-line py-[7px]">
          <span className="tabular font-mono text-[11px] text-muted">{fmtTime(r.at)}</span>
          <span className={`whitespace-nowrap font-mono text-[10px] uppercase tracking-[0.06em] ${r.dir === "in" ? "text-basil" : "text-faint"}`}>{r.dir === "in" ? "↙ in" : "↗ out"}</span>
          <span className="truncate font-mono text-[11.5px] text-ink" title={r.who}>
            {r.guest_id ? <span className="text-muted">{r.guest_id} </span> : null}
            {r.who}
          </span>
          {r.dir === "out" ? (
            <span className="truncate text-[12.5px] text-ink" title={r.error ?? r.subject}>
              {r.subject}
              {r.error ? <span className="ml-2 font-mono text-[10.5px] text-terracotta">{r.error}</span> : null}
            </span>
          ) : (
            <span className="min-w-0 text-[12.5px]">
              <span className="block truncate text-ink" title={r.text}>
                “{r.text || "(empty)"}”
              </span>
              <span className="block truncate font-mono text-[10.5px] text-muted">
                {r.intent ? <span className={INTENT_COLOR[r.intent] ?? ""}>{r.intent}</span> : "—"}
                {r.source ? ` · ${r.source}` : ""}
                {r.conf !== null ? ` ${r.conf.toFixed(2)}` : ""}
                {r.outcome ? ` → ${r.outcome.replace(/_/g, " ")}` : " → queued"}
                {r.origin !== "email" ? ` · ${r.origin}` : r.match ? ` · via ${r.match.replace("_", " ")}` : ""}
              </span>
            </span>
          )}
          <span className="text-right">
            {r.dir === "out" ? (
              <Chip {...(OUT_CHIP[r.status] ?? { label: r.status, cls: "border-line text-muted" })} title={r.reason ? `reason: ${r.reason.replace(/_/g, " ")}` : undefined} />
            ) : (
              <Chip label="Reply" cls="border-transparent bg-basil-tint text-basil" />
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

function GuestTable({ guests, now, onSelect, selected }: { guests: ActivityGuest[]; now: number; onSelect: (id: string) => void; selected: string | null }) {
  const body = useRef<HTMLTableSectionElement>(null);
  const prevStatus = useRef<Map<string, string> | null>(null);

  // Initial render: a quick stagger, capped at ~300ms in total.
  useGSAP(
    () => {
      const rows = body.current?.querySelectorAll("tr");
      if (!rows || rows.length === 0) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION, () => {
        gsap.from(rows, { opacity: 0, y: 4, duration: 0.2, ease: "power2.out", stagger: Math.min(0.015, 0.3 / rows.length) });
      });
      return () => mm.revert();
    },
    { scope: body },
  );

  // A row flashes its status tint when its status changes.
  const statusKey = guests.map((g) => `${g.guest_id}:${g.status}`).join("|");
  useGSAP(
    () => {
      const current = new Map(guests.map((g) => [g.guest_id, g.status]));
      const before = prevStatus.current;
      prevStatus.current = current;
      if (!before || !body.current) return;
      const changed = guests.filter((g) => before.get(g.guest_id) !== g.status);
      if (changed.length === 0) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION, () => {
        for (const g of changed) {
          const row = body.current!.querySelector(`tr[data-id="${CSS.escape(g.guest_id)}"]`);
          if (row) gsap.fromTo(row, { backgroundColor: STATUS_TINT[g.status] ?? "#f3f1ec" }, { backgroundColor: "rgba(255,255,255,0)", duration: 0.6, ease: "power1.out", clearProps: "backgroundColor" });
        }
      });
      return () => mm.revert();
    },
    { dependencies: [statusKey], scope: body },
  );

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[600px] border-collapse text-left">
        <thead>
          <tr className="border-y border-line font-mono text-[10px] uppercase tracking-[0.08em] text-muted">
            <th className="py-1.5 pr-3 font-normal">ID</th>
            <th className="py-1.5 pr-3 font-normal">Guest</th>
            <th className="py-1.5 pr-3 font-normal">Status</th>
            <th className="py-1.5 pr-3 font-normal">State</th>
            <th className="py-1.5 pr-3 text-right font-normal">+1s</th>
            <th className="py-1.5 pr-3 font-normal">Dietary</th>
            <th className="py-1.5 pr-3 text-right font-normal">Rem.</th>
            <th className="py-1.5 font-normal">Last contact</th>
          </tr>
        </thead>
        <tbody ref={body}>
          {guests.map((g) => (
            <tr
              key={g.guest_id}
              data-id={g.guest_id}
              tabIndex={0}
              onClick={() => onSelect(g.guest_id)}
              onKeyDown={(e) => e.key === "Enter" && onSelect(g.guest_id)}
              aria-label={`Open the decision trail for ${g.guest_id}`}
              className={`cursor-pointer border-b border-line align-baseline outline-none hover:bg-surface focus-visible:bg-basil-tint ${selected === g.guest_id ? "bg-surface shadow-[inset_2px_0_0_var(--color-basil)]" : ""}`}
            >
              <td className="py-[7px] pr-3 font-mono text-[12px] text-ink">{g.guest_id}</td>
              <td className="max-w-[200px] py-[7px] pr-3">
                <div className="flex items-baseline gap-1.5">
                  <span className="truncate text-[13px] font-medium text-ink">{g.name || "—"}</span>
                  {g.vip && <span className="font-mono text-[9px] font-medium tracking-[0.1em] text-brass">VIP</span>}
                </div>
                <div className="truncate font-mono text-[10.5px] text-muted">{g.email}</div>
              </td>
              <td className="py-[7px] pr-3">
                <Status status={g.status} />
              </td>
              <td className="py-[7px] pr-3 font-mono text-[10.5px] text-muted">
                {g.state.toLowerCase().replace(/_/g, " ")}
                {g.opted_out && g.state !== "OPTED_OUT" ? " · re-consented" : ""}
                {g.clarify_sent && g.state !== "CLARIFY_SENT" ? " · clarified" : ""}
              </td>
              <td className="tabular py-[7px] pr-3 text-right font-mono text-[12px]">{g.state === "CONFIRMED_YES" ? g.plus_ones : <span className="text-noreply">·</span>}</td>
              <td className="py-[7px] pr-3 font-mono text-[10.5px] text-ink" title={g.dietary_raw ?? undefined}>
                {g.dietary.length ? g.dietary.map(dietLabel).join(", ") : <span className="text-noreply">·</span>}
              </td>
              <td className="tabular py-[7px] pr-3 text-right font-mono text-[11px] text-muted">{g.reminders_sent}/2</td>
              <td className="py-[7px] font-mono text-[10.5px] text-muted" title={g.last_contacted ?? undefined}>
                {relative(g.last_contacted, now)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SendingControl({ runId, system, aborted, live, onDone }: { runId: string; system: Activity["system"]; aborted: boolean; live: boolean; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const post = async (url: string, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    try {
      await fetch(url, { method: "POST" });
      await onDone();
    } finally {
      setBusy(false);
    }
  };
  const paused = system.sending_paused;
  return (
    <section className="mt-7 border-t border-line pt-5">
      <div className="flex items-baseline justify-between">
        <Label>Outbound email · all runs</Label>
      </div>
      <div className={`mt-1.5 flex items-center justify-between gap-2 rounded-[3px] border px-2.5 py-2 ${paused ? "border-terracotta/40 bg-terracotta-tint" : "border-line bg-surface"}`}>
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.06em]">
          <span className={`inline-block size-[7px] rounded-full ${paused ? "bg-terracotta" : "bg-basil"}`} />
          <span className={paused ? "text-terracotta" : "text-ink"}>{paused ? "Paused" : "Sending"}</span>
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            paused
              ? post("/api/admin/resume", "Resume sending for every run? Queued emails will start going out on the next tick.")
              : post("/api/admin/pause", "Pause ALL outbound email? Queued emails stay queued; replies are still read and runs still close.")
          }
          className={`rounded-[3px] border px-2 py-0.5 text-[11.5px] font-medium disabled:opacity-50 ${paused ? "border-basil/40 bg-surface text-basil" : "border-terracotta/40 bg-surface text-terracotta"}`}
        >
          {paused ? "Resume" : "Pause all"}
        </button>
      </div>
      {paused && <p className="mt-1.5 text-[11.5px] leading-snug text-muted">Kill switch on{system.paused_at ? ` since ${fmtTime(system.paused_at, false)} IST` : ""}. Emails queue but nothing is sent; ticks keep running.</p>}
      <div className="mt-3">
        {aborted ? (
          <p className="font-mono text-[10.5px] text-terracotta">Guest email stopped for this run. Host emails still go.</p>
        ) : live ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => post(`/api/run/${runId}/abort`, "Stop all guest email for THIS run? Queued guest emails are cancelled and none will be sent. Replies are still read and the host still gets the final report. This can't be undone.")}
            className="text-[11.5px] text-muted underline decoration-line-strong underline-offset-2 hover:text-terracotta disabled:opacity-50"
          >
            Stop guest email for this run…
          </button>
        ) : null}
      </div>
    </section>
  );
}

function StatusStrip({ data }: { data: Activity }) {
  const cls = data.inbound.map((i) => i.classification).filter(Boolean) as NonNullable<Activity["inbound"][number]["classification"]>[];
  const gem = cls.filter((c) => c.source === "gemini").length;
  const fb = cls.length - gem;
  const reasons = new Map<string, number>();
  for (const c of cls) {
    if (c.source !== "fallback") continue;
    const r = (c as { fallback_reason?: string }).fallback_reason?.replace(/:.*$/, "") ?? "keywords";
    reasons.set(r, (reasons.get(r) ?? 0) + 1);
  }
  const topReason = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const by = (s: string) => data.outbox.filter((o) => o.status === s).length;
  const items: { label: string; value: string; tone: "quiet" | "warn" | "bad"; title?: string }[] = [
    { label: "classifier", value: cls.length ? `gemini ${gem} · fallback ${fb}` : "no replies yet", tone: fb > 0 && gem === 0 && cls.length > 0 ? "warn" : "quiet", title: topReason ? `most common fallback reason: ${topReason}` : undefined },
    { label: "sent", value: String(by("sent")), tone: "quiet" },
    { label: "queued", value: String(by("pending") + by("sending")), tone: data.system.sending_paused && by("pending") > 0 ? "warn" : "quiet" },
    { label: "simulated", value: String(by("simulated")), tone: "quiet", title: "reserved test domains (example.com, .test…) or direct mode — recorded, never sent" },
    { label: "throttled", value: String(by("throttled")), tone: by("throttled") ? "warn" : "quiet", title: "over the send budget — recorded, not sent" },
    { label: "cancelled", value: String(by("cancelled")), tone: by("cancelled") ? "warn" : "quiet" },
    { label: "failed", value: String(by("failed") + by("unknown") + by("capped")), tone: by("failed") + by("unknown") + by("capped") ? "bad" : "quiet" },
    { label: "persisted", value: data.run.persisted ? `yes · ${data.inbound.length} replies, ${data.outbox.length} emails` : "NO", tone: data.run.persisted ? "quiet" : "bad" },
    { label: "sending", value: data.system.sending_paused ? "PAUSED" : data.guest_mail_aborted ? "stopped for run" : "live", tone: data.system.sending_paused || data.guest_mail_aborted ? "bad" : "quiet" },
  ];
  return (
    <div className="mb-7 flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line pb-2.5 font-mono text-[10.5px] text-muted" aria-label="System status for this run">
      {items.map((it) => (
        <span key={it.label} title={it.title} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          {it.tone !== "quiet" && <span className={`inline-block size-[6px] rounded-full ${it.tone === "bad" ? "bg-terracotta" : "bg-brass"}`} />}
          <span className="uppercase tracking-[0.06em]">{it.label}</span>
          <span className={it.tone === "bad" ? "text-terracotta" : it.tone === "warn" ? "text-brass" : "text-ink"}>{it.value}</span>
        </span>
      ))}
    </div>
  );
}

function Kv({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[92px_1fr] gap-3 py-[3px]">
      <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted">{k}</span>
      <span className="min-w-0 text-[12.5px] text-ink">{children}</span>
    </div>
  );
}

function OverridePanel({ runId, guest, data, open, onDone }: { runId: string; guest: ActivityGuest; data: Activity; open: boolean; onDone: () => Promise<void> }) {
  const [status, setStatus] = useState<"ATTENDING" | "DECLINED">(guest.state === "CONFIRMED_YES" ? "ATTENDING" : "ATTENDING");
  const [plus, setPlus] = useState<string>(String(guest.state === "CONFIRMED_YES" ? guest.plus_ones : 0));
  const [actor, setActor] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const history = data.overrides.filter((o) => o.guest_id === guest.guest_id);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/run/${runId}/override`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ guest_id: guest.guest_id, status, plus_ones: status === "ATTENDING" ? Number(plus) : null, actor: actor || undefined, note: note || undefined }),
      });
      const j = await res.json().catch(() => null);
      setMsg(j?.message ?? `HTTP ${res.status}`);
      if (j?.ok) {
        setNote("");
        await onDone();
      }
    } catch {
      setMsg("Request failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <div className="mb-1.5 flex items-baseline justify-between">
        <div className="font-serif text-[17px] leading-none">Host override</div>
        <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted">audited · no email sent</span>
      </div>
      {open ? (
        <div className="rounded-[3px] border border-line bg-surface p-3">
          <div className="flex flex-wrap items-center gap-2">
            {(["ATTENDING", "DECLINED"] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setStatus(s)}
                aria-pressed={status === s}
                className={`inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-1 font-mono text-[11px] uppercase tracking-[0.04em] ${status === s ? "border-ink text-ink" : "border-line text-muted hover:text-ink"}`}
              >
                <StatusDot status={s} />
                {s}
              </button>
            ))}
            {status === "ATTENDING" && (
              <label className="ml-1 inline-flex items-center gap-1.5 font-mono text-[11px] text-muted">
                +1s
                <input type="number" min={0} max={20} value={plus} onChange={(e) => setPlus(e.target.value)} className="h-7 w-14 rounded-[3px] border border-line-strong bg-bone px-1.5 text-ink" />
              </label>
            )}
          </div>
          <div className="mt-2 grid grid-cols-[120px_1fr] gap-2">
            <input value={actor} onChange={(e) => setActor(e.target.value)} placeholder="Your name" className="h-7 rounded-[3px] border border-line-strong bg-bone px-2 text-[12px]" />
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why (e.g. called the guest)" className="h-7 rounded-[3px] border border-line-strong bg-bone px-2 text-[12px]" />
          </div>
          <div className="mt-2 flex items-center gap-3">
            <button type="button" disabled={busy} onClick={save} className="h-7 rounded-[3px] bg-ink px-3 text-[12px] font-medium text-bone disabled:opacity-50">
              {busy ? "Saving…" : "Save override"}
            </button>
            {msg && <span className="text-[11.5px] text-muted">{msg}</span>}
          </div>
          <p className="mt-2 text-[11px] leading-snug text-faint">Corrects the agent&apos;s judgement for this guest. If the guest replied, the correction is also saved as labelled eval data.</p>
        </div>
      ) : (
        <p className="text-muted">The window has closed; overrides are only possible while it is open.</p>
      )}
      {history.length > 0 && (
        <ul className="mt-3 border-t border-line">
          {history.map((o) => (
            <li key={o.id} className="border-b border-line py-2 text-[12px]">
              <div className="font-mono text-[10.5px] text-muted">
                {fmtDateTime(o.created_at)} IST · {o.actor}
                {o.correction ? " · eval correction" : ""}
              </div>
              <div className="mt-0.5 font-mono text-[11.5px] text-ink">
                {o.from_state.toLowerCase().replace(/_/g, " ")}
                {o.from_state === "CONFIRMED_YES" ? ` +${o.from_plus_ones}` : ""} → {o.to_state.toLowerCase().replace(/_/g, " ")}
                {o.to_state === "CONFIRMED_YES" ? ` +${o.to_plus_ones}` : ""}
              </div>
              {o.classification && (
                <div className="font-mono text-[10.5px] text-muted">
                  disagreed with {o.classification.source}: {o.classification.intent} at {Number(o.classification.confidence).toFixed(2)}
                </div>
              )}
              {o.note && <div className="text-[12px] text-ink">“{o.note}”</div>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TrailDrawer({ guest, data, onClose, children }: { guest: ActivityGuest; data: Activity; onClose: () => void; children?: React.ReactNode }) {
  const replies = data.inbound.filter((i) => i.guest_id === guest.guest_id).sort((a, b) => (a.received_at ?? "").localeCompare(b.received_at ?? ""));
  const emails = data.outbox.filter((o) => o.guest_id === guest.guest_id).sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
  const [showRaw, setShowRaw] = useState<number | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-40 flex justify-end" role="dialog" aria-modal="true" aria-label={`Decision trail for ${guest.guest_id}`}>
      <button type="button" aria-label="Close" onClick={onClose} className="absolute inset-0 cursor-default bg-ink/10" />
      <aside className="relative h-full w-full max-w-[520px] overflow-y-auto border-l border-line bg-bone">
        <header className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-line bg-bone px-6 pb-3 pt-5">
          <div className="min-w-0">
            <Label>Decision trail</Label>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-[13px] text-ink">{guest.guest_id}</span>
              <span className="truncate font-serif text-[22px] leading-none">{guest.name || "—"}</span>
              {guest.vip && <span className="font-mono text-[9px] font-medium tracking-[0.1em] text-brass">VIP</span>}
            </div>
            <div className="mt-1 truncate font-mono text-[11px] text-muted">{guest.email}</div>
          </div>
          <button type="button" onClick={onClose} className="rounded-[3px] border border-line px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted hover:text-ink">
            Esc
          </button>
        </header>

        <div className="space-y-7 px-6 py-5">
          <section>
            <div className="flex items-center gap-3">
              <Status status={guest.status} />
              <span className="font-mono text-[10.5px] text-muted">state {guest.state.toLowerCase().replace(/_/g, " ")}</span>
            </div>
            <p className="mt-2 text-[12.5px] leading-relaxed text-ink">{guest.label_reason}</p>
            {guest.seat && (
              <div className={`mt-3 border-l-2 pl-3 ${guest.seat.seated ? "border-basil" : "border-brass"}`}>
                <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted">Allocator</div>
                <p className="mt-0.5 text-[12.5px] leading-relaxed text-ink">{guest.seat.why}</p>
                <div className="mt-1.5 flex h-[4px] w-full overflow-hidden rounded-full bg-line" aria-hidden>
                  <div className="h-full bg-noreply" style={{ width: `${Math.min(100, (guest.seat.seats_before / guest.seat.capacity) * 100)}%` }} />
                  <div
                    className={`h-full ${guest.seat.seated ? "bg-basil" : "bg-brass/60"}`}
                    style={{ width: `${Math.min(100 - Math.min(100, (guest.seat.seats_before / guest.seat.capacity) * 100), (guest.seat.party / guest.seat.capacity) * 100)}%` }}
                  />
                </div>
                <div className="mt-1 font-mono text-[10.5px] text-muted">
                  confirmed {fmtTime(guest.confirmed_at)} IST · party {guest.seat.party} · seats {guest.seat.seats_before}→{guest.seat.seats_after} / {guest.seat.capacity}
                </div>
              </div>
            )}
          </section>

          <section>
            <div className="mb-1.5 font-serif text-[17px] leading-none">Replies</div>
            {replies.length === 0 ? (
              <p className="text-muted">No replies received.</p>
            ) : (
              <ol className="space-y-4">
                {replies.map((r, idx) => {
                  const c = r.classification;
                  return (
                    <li key={r.id} className="border-t border-line pt-3">
                      <div className="flex items-baseline justify-between font-mono text-[10.5px] text-muted">
                        <span>
                          #{idx + 1} · {fmtDateTime(r.received_at)} IST · {r.source}
                          {r.match ? ` · matched by ${r.match.replace(/_/g, " ")}` : ""}
                        </span>
                        {r.raw && r.raw !== r.text && (
                          <button type="button" onClick={() => setShowRaw(showRaw === r.id ? null : r.id)} className="underline underline-offset-2 hover:text-ink">
                            {showRaw === r.id ? "hide original" : "show original"}
                          </button>
                        )}
                      </div>
                      <blockquote className="mt-1.5 border-l-2 border-line-strong pl-3 text-[13px] text-ink">“{r.text || "(empty)"}”</blockquote>
                      {showRaw === r.id && <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap bg-surface p-2 font-mono text-[11px] text-muted">{r.raw}</pre>}
                      {c ? (
                        <div className="mt-2">
                          <Kv k="Decided by">
                            {c.source === "gemini" ? (
                              <span className="font-mono text-[11.5px]">gemini · {c.model ?? "model"}</span>
                            ) : (
                              <span className="font-mono text-[11.5px] text-brass">keyword fallback</span>
                            )}
                          </Kv>
                          {c.source === "fallback" && (
                            <Kv k="Why fallback">
                              <span className="font-mono text-[11px]">{c.fallback_reason ?? "—"}</span>
                              {c.gemini_intent && (
                                <span className="font-mono text-[11px] text-muted">
                                  {" "}
                                  (gemini said {c.gemini_intent} at {c.gemini_confidence?.toFixed(2)})
                                </span>
                              )}
                            </Kv>
                          )}
                          <Kv k="Confidence">
                            <span className="tabular font-mono text-[11.5px]">{c.confidence.toFixed(2)}</span>
                          </Kv>
                          <Kv k="Intent">
                            <span className={`font-mono text-[11.5px] ${INTENT_COLOR[c.intent] ?? ""}`}>{c.intent}</span>
                          </Kv>
                          <Kv k="Plus-ones">
                            <span className="font-mono text-[11.5px]">{c.plus_ones ?? "not stated"}</span>
                          </Kv>
                          <Kv k="Dietary">
                            <span className="font-mono text-[11.5px]">
                              {c.dietary === null ? "not stated" : Object.keys(c.dietary).length === 0 ? "none" : Object.entries(c.dietary).map(([t, n]) => `${dietLabel(t)} ×${n}`).join(", ")}
                            </span>
                          </Kv>
                          {c.reason && (
                            <Kv k="Reason">
                              <span className="text-[12px] text-muted">{c.reason}</span>
                            </Kv>
                          )}
                          <Kv k="Outcome">
                            <span className="font-mono text-[11.5px]">{(r.outcome ?? "queued").replace(/_/g, " ")}</span>
                          </Kv>
                        </div>
                      ) : (
                        <p className="mt-2 font-mono text-[11px] text-muted">Not classified ({r.outcome ?? "pending"}).</p>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          <section>
            <div className="mb-1.5 font-serif text-[17px] leading-none">Emails to this guest</div>
            {emails.length === 0 ? (
              <p className="text-muted">None.</p>
            ) : (
              <ul className="border-t border-line">
                {emails.map((o) => (
                  <li key={o.id} className="grid grid-cols-[60px_1fr_auto] items-baseline gap-3 border-b border-line py-1.5">
                    <span className="tabular font-mono text-[11px] text-muted">{fmtTime(o.sent_at ?? o.created_at)}</span>
                    <span className="min-w-0 truncate text-[12.5px]" title={o.error ?? o.subject}>
                      {o.subject}
                    </span>
                    <Chip {...(OUT_CHIP[o.status] ?? { label: o.status, cls: "border-line text-muted" })} title={o.reason ?? undefined} />
                  </li>
                ))}
              </ul>
            )}
          </section>

          {children}
        </div>
      </aside>
    </div>
  );
}

const PRESETS = ["Yes, count me in — 2 of us, both veg", "maybe, let me check", "Sorry, can't make it", "please stop emailing me", "haan aa raha hoon, +1"];

function Harness({ runId, guests, live, onDone }: { runId: string; guests: ActivityGuest[]; live: boolean; onDone: () => Promise<void> }) {
  const [guest, setGuest] = useState(guests[0]?.guest_id ?? "");
  const [text, setText] = useState(PRESETS[0]);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const act = async (label: string, url: string, body?: unknown) => {
    setBusy(label);
    setNote(null);
    try {
      const res = await fetch(url, { method: "POST", headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
      const j = await res.json().catch(() => null);
      if (!res.ok || j?.ok === false) setNote(j?.message ?? `HTTP ${res.status}`);
      else if (label === "reply")
        setNote(
          j?.tick?.skipped
            ? `Reply stored (matched via ${j?.match ?? "?"}); the run was busy, so it applies on the next tick.`
            : `Reply matched via ${String(j?.match ?? "?").replace("_", " ")} and applied.`,
        );
      else if (label === "tick") setNote(`Tick ran: ${j?.runs?.[0]?.replies_applied ?? 0} replies applied, ${Object.values((j?.runs?.[0]?.queued ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0)} email(s) queued.`);
      else setNote("Window closed. Final report generated.");
      await onDone();
    } catch {
      setNote("Request failed.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="harness mt-10 rounded-[4px] border border-dashed border-line-strong p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-ink">Test harness</div>
        <div className="text-[12px] text-muted">Not part of the production flow. Injects replies through the same path as real email.</div>
      </div>
      {!live ? (
        <p className="mt-3 text-muted">This run is not open, so there is nothing to simulate. Direct-mode runs are final on upload.</p>
      ) : (
        <div className="mt-3 grid gap-3 md:grid-cols-[150px_1fr_auto]">
          <select value={guest} onChange={(e) => setGuest(e.target.value)} className="h-8 rounded-[3px] border border-line-strong bg-surface px-2 font-mono text-[12px]">
            {guests.map((g) => (
              <option key={g.guest_id} value={g.guest_id}>
                {g.guest_id} {g.name ? `· ${g.name.split(" ")[0]}` : ""}
              </option>
            ))}
          </select>
          <div>
            <input value={text} onChange={(e) => setText(e.target.value)} className="h-8 w-full rounded-[3px] border border-line-strong bg-surface px-2 text-[13px]" placeholder="Reply text, in the guest's words" />
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {PRESETS.map((p) => (
                <button key={p} type="button" onClick={() => setText(p)} className="rounded-[3px] border border-line bg-surface/70 px-1.5 py-px text-[11px] text-muted hover:text-ink">
                  {p}
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            disabled={!!busy || !guest}
            onClick={() => act("reply", "/api/simulate-reply", { run_id: runId, guest_id: guest, reply_text: text })}
            className="h-8 rounded-[3px] bg-ink px-3 text-[12px] font-medium text-bone disabled:opacity-50"
          >
            {busy === "reply" ? "Sending…" : "Simulate reply"}
          </button>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-dashed border-line-strong pt-3">
        <button type="button" disabled={!!busy} onClick={() => act("tick", `/api/tick?run=${runId}`)} className="h-7 rounded-[3px] border border-line-strong bg-surface px-2.5 text-[12px] disabled:opacity-50">
          {busy === "tick" ? "Running…" : "Run tick now"}
        </button>
        {live && (
          <button
            type="button"
            disabled={!!busy}
            onClick={() => {
              if (window.confirm("Close the RSVP window now? Seats are allocated and the final emails go out. This can't be undone.")) void act("close", `/api/close/${runId}`);
            }}
            className="h-7 rounded-[3px] border border-terracotta/40 bg-surface px-2.5 text-[12px] text-terracotta disabled:opacity-50"
          >
            {busy === "close" ? "Closing…" : "Force close window"}
          </button>
        )}
        {note && <span className="font-mono text-[11px] text-muted">{note}</span>}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------

export function Dashboard({ initial, runId }: { initial: Activity; runId: string }) {
  const [data, setData] = useState<Activity>(initial);
  const [now, setNow] = useState<number>(() => new Date(initial.now).getTime());
  const [stale, setStale] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const closeDrawer = useCallback(() => setSelected(null), []);
  const run = data.run;
  const open = run.status === "OPEN" && run.mode === "live";

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/run/${runId}/activity`, { cache: "no-store" });
      const j = await res.json();
      if (j?.ok) {
        setData(j as Activity);
        setStale(false);
      } else setStale(true);
    } catch {
      setStale(true);
    }
  }, [runId]);

  // Poll every 5s while the window is open; each poll also pokes the tick for this run.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const loop = async () => {
      await fetch(`/api/tick?run=${runId}`, { method: "POST" }).catch(() => undefined);
      if (alive) await refresh();
    };
    const id = setInterval(loop, 5000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [open, runId, refresh]);

  useEffect(() => {
    setNow(Date.now());
    if (!open) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [open]);

  const logRows: LogRow[] = useMemo(() => {
    const rows: LogRow[] = [
      ...data.outbox.map((o) => ({
        key: `o${o.id}`,
        at: o.sent_at ?? o.created_at,
        dir: "out" as const,
        kind: o.kind,
        who: o.to,
        subject: o.subject,
        status: o.status,
        reason: o.reason,
        error: o.error,
        guest_id: o.guest_id,
      })),
      ...data.inbound.map((i) => ({
        key: `i${i.id}`,
        at: i.received_at,
        dir: "in" as const,
        who: i.from ?? "—",
        text: i.text ?? "",
        intent: i.classification?.intent ?? null,
        source: i.classification?.source ?? null,
        conf: typeof i.classification?.confidence === "number" ? i.classification.confidence : null,
        outcome: i.outcome,
        guest_id: i.guest_id,
        origin: i.source,
        match: i.match,
      })),
    ];
    return rows.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || b.key.localeCompare(a.key));
  }, [data.outbox, data.inbound]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { ATTENDING: 0, WAITLISTED: 0, DECLINED: 0, NO_REPLY: 0 };
    for (const g of data.guests) c[g.status] = (c[g.status] ?? 0) + 1;
    return c;
  }, [data.guests]);

  const emailCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const o of data.outbox) c[o.status] = (c[o.status] ?? 0) + 1;
    return c;
  }, [data.outbox]);

  const invalid = run.status === "INVALID";

  return (
    <div className="mx-auto grid max-w-[1440px] gap-x-10 px-5 md:grid-cols-[250px_minmax(0,1fr)] md:px-8">
      {/* Rail */}
      <aside className="border-b border-line py-6 md:sticky md:top-0 md:h-dvh md:overflow-y-auto md:border-b-0 md:border-r md:pr-6">
        <Wordmark small />
        <div className="mt-8">
          <Status status={run.status} />
          <h1 className="mt-2 font-serif text-[26px] leading-[1.05] text-ink">{run.event_name ?? "Untitled event"}</h1>
          <div className="mt-1 font-mono text-[12px] text-muted">[{run.event_id ?? "no id"}]</div>
        </div>

        {!invalid && (
          <>
            <div className="mt-7">
              <Label>Headcount</Label>
              <div className="mt-0.5 flex items-baseline gap-2">
                <CountUp value={run.total_headcount} className="tabular text-[44px] font-medium leading-none tracking-[-0.02em] text-ink" />
                <span className="font-mono text-[11px] text-muted">{run.final ? "final" : "so far"}</span>
              </div>
            </div>
            <div className="mt-5">
              <SeatMeter seated={run.total_headcount} capacity={run.venue_capacity ?? 0} waitlisted={counts.WAITLISTED} />
            </div>
            <div className="mt-6">
              <Countdown closesAt={run.closes_at} closedAt={run.closed_at} now={now} status={run.status} />
            </div>
          </>
        )}

        <dl className="mt-7 space-y-2.5 border-t border-line pt-5">
          {[
            ["Host", run.host_email ?? "—"],
            ["Mode", run.mode === "direct" ? "direct (inline replies)" : "live email"],
            ["Window", run.rsvp_window_minutes ? `${run.rsvp_window_minutes} min · reminders every ${run.reminder_gap_minutes}` : "—"],
            ["Started", fmtDateTime(run.started_at)],
            ["Run", runId],
          ].map(([k, v]) => (
            <div key={k}>
              <Label>{k}</Label>
              <div className="mt-0.5 truncate font-mono text-[11.5px] text-ink" title={v}>
                {v}
              </div>
            </div>
          ))}
        </dl>

        {!invalid && <SendingControl runId={runId} system={data.system} aborted={data.guest_mail_aborted} live={open} onDone={refresh} />}

        {stale && <p className="mt-5 font-mono text-[10.5px] text-terracotta">Connection lost — retrying.</p>}
      </aside>

      {/* Main */}
      <main className="min-w-0 py-6">
        {!invalid && <StatusStrip data={data} />}
        {invalid ? (
          <section>
            <div className="border-l-2 border-terracotta bg-surface px-5 py-4">
              <div className="font-serif text-[24px] leading-tight text-terracotta">Upload rejected</div>
              <p className="mt-1 max-w-[720px] text-[13px] text-ink">{run.message}</p>
            </div>
            <table className="mt-5 w-full border-collapse text-left">
              <thead>
                <tr className="border-y border-line font-mono text-[10px] uppercase tracking-[0.08em] text-muted">
                  <th className="py-1.5 pr-4 font-normal">Code</th>
                  <th className="py-1.5 pr-4 font-normal">Where</th>
                  <th className="py-1.5 font-normal">Problem</th>
                </tr>
              </thead>
              <tbody>
                {run.errors.map((e, i) => (
                  <tr key={i} className="border-b border-line align-baseline">
                    <td className="py-2 pr-4 font-mono text-[11.5px] text-terracotta">{e.code}</td>
                    <td className="py-2 pr-4 font-mono text-[11px] text-muted">{[e.sheet, e.column, e.guest_id, e.row ? `row ${e.row}` : null].filter(Boolean).join(" · ") || "—"}</td>
                    <td className="py-2 text-[13px]">{e.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : (
          <div className="grid gap-x-8 gap-y-10 xl:grid-cols-[minmax(0,1fr)_330px]">
            <section className="min-w-0">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-3">
                <h2 className="font-serif text-[20px] leading-none">Guests</h2>
                <div className="flex flex-wrap gap-4">
                  {(["ATTENDING", "WAITLISTED", "DECLINED", "NO_REPLY"] as const).map((s) => (
                    <span key={s} className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.04em] text-muted">
                      <StatusDot status={s} />
                      {s.replace("_", " ")} <span className="tabular text-ink">{counts[s] ?? 0}</span>
                    </span>
                  ))}
                </div>
              </div>
              <GuestTable guests={data.guests} now={now} onSelect={setSelected} selected={selected} />
              <p className="mt-1.5 font-mono text-[10px] text-faint">Select a guest for the full decision trail.</p>
            </section>

            <section className="xl:row-span-2">
              <div className="mb-2 flex items-baseline justify-between">
                <h2 className="font-serif text-[20px] leading-none">Report</h2>
                <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted">{run.headcount_field_mode.replace("_", " ")}</span>
              </div>
              <Receipt report={run.report} eventId={run.event_id} eventName={run.event_name} final={run.final} reportUrl={`/api/run/${runId}/report.txt`} />
              <p className="mt-4 text-[12px] leading-relaxed text-muted">
                Byte-identical to the host&apos;s <span className="font-mono text-[11px] text-ink">Final headcount</span> email. Third field: {run.headcount_field_mode === "plus_ones" ? "plus-ones each guest brings" : "total seats per party"}.
              </p>
              {run.warnings.length > 0 && (
                <ul className="mt-5 space-y-1.5 border-t border-line pt-3">
                  {run.warnings.map((w, i) => (
                    <li key={i} className="text-[12px] text-muted">
                      <span className="font-mono text-[10.5px] text-brass">{w.code}</span> {w.message}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="min-w-0">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-3">
                <h2 className="font-serif text-[20px] leading-none">Email activity</h2>
                <div className="flex flex-wrap gap-3 font-mono text-[10.5px] uppercase tracking-[0.04em] text-muted">
                  {Object.entries(emailCounts).map(([k, v]) => (
                    <span key={k}>
                      {k} <span className="tabular text-ink">{v}</span>
                    </span>
                  ))}
                  <span>
                    replies <span className="tabular text-ink">{data.inbound.length}</span>
                  </span>
                </div>
              </div>
              <ActivityLog rows={logRows} />
            </section>
          </div>
        )}

        <details className="mt-10 border-t border-line pt-3">
          <summary className="cursor-pointer font-mono text-[10.5px] uppercase tracking-[0.1em] text-muted">Run log · {data.logs.length}</summary>
          <ul className="mt-2 space-y-0.5">
            {data.logs.map((l, i) => (
              <li key={i} className="grid grid-cols-[64px_44px_1fr] gap-3 font-mono text-[11px]">
                <span className="text-muted">{fmtTime(l.at)}</span>
                <span className={l.level === "error" ? "text-terracotta" : l.level === "warn" ? "text-brass" : "text-faint"}>{l.level}</span>
                <span className="text-ink">{l.message}</span>
              </li>
            ))}
          </ul>
        </details>

        {!invalid && <Harness runId={runId} guests={data.guests} live={open} onDone={refresh} />}
      </main>
      {selected && data.guests.find((g) => g.guest_id === selected) && (
        <TrailDrawer guest={data.guests.find((g) => g.guest_id === selected)!} data={data} onClose={closeDrawer}>
          <OverridePanel key={selected} runId={runId} guest={data.guests.find((g) => g.guest_id === selected)!} data={data} open={open} onDone={refresh} />
        </TrailDrawer>
      )}
    </div>
  );
}
