// Small presentational pieces. Server-safe (no hooks).
import Link from "next/link";

export const STATUS_COLOR: Record<string, string> = {
  ATTENDING: "var(--color-basil)",
  WAITLISTED: "var(--color-brass)",
  DECLINED: "var(--color-declined)",
  NO_REPLY: "var(--color-noreply)",
  OPEN: "var(--color-basil)",
  CLOSED: "var(--color-declined)",
  INVALID: "var(--color-terracotta)",
};

export const STATUS_TINT: Record<string, string> = {
  ATTENDING: "#e6efe7",
  WAITLISTED: "#f5eedf",
  DECLINED: "#eeeeea",
  NO_REPLY: "#f3f1ec",
};

export function StatusDot({ status, className = "" }: { status: string; className?: string }) {
  return <span aria-hidden className={`inline-block size-[7px] shrink-0 rounded-full ${className}`} style={{ background: STATUS_COLOR[status] ?? "var(--color-noreply)" }} />;
}

export function Status({ status, className = "" }: { status: string; className?: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.04em] ${className}`}>
      <StatusDot status={status} />
      <span className={status === "NO_REPLY" ? "text-muted" : "text-ink"}>{status.replace("_", " ")}</span>
    </span>
  );
}

export function Wordmark({ small = false }: { small?: boolean }) {
  return (
    <Link href="/" className="group inline-flex items-baseline gap-2 no-underline">
      <span className={`whitespace-nowrap font-serif leading-none text-ink ${small ? "text-[22px]" : "text-[28px] sm:text-[34px]"}`}>
        Basil <span className="italic text-brass">&amp;</span> Brass
      </span>
      {!small && <span className="hidden whitespace-nowrap font-mono text-[10px] uppercase tracking-[0.12em] text-muted sm:inline">RSVP agent</span>}
    </Link>
  );
}

export function SectionTitle({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="mb-2 flex items-baseline justify-between gap-4">
      <h2 className="font-serif text-[20px] leading-none text-ink">{children}</h2>
      {right}
    </div>
  );
}

export function Label({ children }: { children: React.ReactNode }) {
  return <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted">{children}</div>;
}

const IST = "Asia/Kolkata";

/** Deterministic (same on server and client): fixed time zone, fixed locale. */
export function fmtTime(iso: string | null | undefined, withSeconds = true): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit", second: withSeconds ? "2-digit" : undefined, hour12: false }).format(new Date(iso));
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", { timeZone: IST, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
}

export function relative(iso: string | null | undefined, now: number): string {
  if (!iso) return "—";
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 5) return "now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function dietLabel(tag: string): string {
  return tag.replace(/_/g, " ");
}
