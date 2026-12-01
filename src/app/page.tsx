import Link from "next/link";
import { db } from "@/db/client";
import { listRecentRuns } from "@/db/queries";
import { UploadZone } from "@/components/UploadZone";
import { Label, Status, Wordmark, fmtDateTime } from "@/components/ui";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RecentRun = { id: string; event_id: string | null; event_name: string | null; mode: string; status: string; started_at: string; guest_count: string | number; error_count: string | number };

async function recentRuns(): Promise<RecentRun[] | null> {
  try {
    const sql = await db();
    if (!sql) return null;
    return (await listRecentRuns(sql, 12)) as unknown as RecentRun[];
  } catch {
    return null;
  }
}

export default async function Home() {
  const runs = await recentRuns();
  return (
    <main className="mx-auto max-w-[1040px] px-6 pb-20 pt-10 md:px-10">
      <header className="flex items-end justify-between gap-6 border-b border-line pb-5">
        <Wordmark />
        <nav className="flex gap-5 font-mono text-[11px] uppercase tracking-[0.08em] text-muted">
          <a href="/api/health" className="hover:text-ink">
            Status
          </a>
          <a href="https://github.com/varunagarwal-hub/basil-brass-rsvp" className="hover:text-ink">
            Source
          </a>
        </nav>
      </header>

      <section className="grid gap-10 pt-10 md:grid-cols-[1fr_300px]">
        <div>
          <h1 className="max-w-[560px] text-[22px] font-medium leading-[1.3] tracking-[-0.01em] text-ink">
            Upload one guest list. Every guest is invited, chased and understood — and the host gets a reliable headcount and dietary summary when the window closes.
          </h1>
          <div className="mt-7">
            <UploadZone />
          </div>
        </div>

        <aside className="space-y-6 md:pt-1">
          <div>
            <Label>Input</Label>
            <p className="mt-1.5 text-muted">
              One workbook: a <span className="font-mono text-[12px] text-ink">Guests</span> sheet (guest_id, name, email, vip) and an{" "}
              <span className="font-mono text-[12px] text-ink">Event</span> sheet (one row: event_id, event_name, venue_capacity, host_email, reminder_gap_minutes,
              rsvp_window_minutes).
            </p>
            <a href="/api/sample.xlsx" className="mt-2 inline-block font-mono text-[11px] text-basil underline decoration-basil/40 underline-offset-2">
              Download the template (.xlsx)
            </a>
          </div>
          <div>
            <Label>What happens</Label>
            <ol className="mt-1.5 space-y-1 text-muted">
              <li>
                <span className="font-mono text-[11px] text-faint">01</span> Invites go out; non-repliers get at most two reminders.
              </li>
              <li>
                <span className="font-mono text-[11px] text-faint">02</span> Replies in plain words are read; unclear ones get one question.
              </li>
              <li>
                <span className="font-mono text-[11px] text-faint">03</span> At close: VIPs seated first, then reply order. Never over capacity.
              </li>
              <li>
                <span className="font-mono text-[11px] text-faint">04</span> The host gets the headcount. The caterer is never emailed.
              </li>
            </ol>
          </div>
          <p className="text-[12px] text-faint">Addresses on example.com and other reserved test domains are simulated, never emailed.</p>
        </aside>
      </section>

      <section className="pt-14">
        <div className="mb-2 flex items-baseline justify-between">
          <h2 className="font-serif text-[20px] leading-none">Recent runs</h2>
          <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted">{runs ? `${runs.length} shown` : ""}</span>
        </div>
        {runs === null ? (
          <p className="border-t border-line py-4 text-muted">Run history is unavailable right now.</p>
        ) : runs.length === 0 ? (
          <p className="border-t border-line py-4 text-muted">No runs yet. Upload a guest list to start one.</p>
        ) : (
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-y border-line font-mono text-[10px] uppercase tracking-[0.08em] text-muted">
                <th className="py-1.5 pr-3 font-normal">Status</th>
                <th className="py-1.5 pr-3 font-normal">Event</th>
                <th className="hidden py-1.5 pr-3 font-normal sm:table-cell">Name</th>
                <th className="py-1.5 pr-3 font-normal">Mode</th>
                <th className="py-1.5 pr-3 text-right font-normal">Guests</th>
                <th className="py-1.5 pr-3 font-normal">Started (IST)</th>
                <th className="py-1.5 font-normal">Run</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className="border-b border-line hover:bg-surface">
                  <td className="py-2 pr-3">
                    <Status status={r.status} />
                  </td>
                  <td className="py-2 pr-3 font-mono text-[12px]">{r.event_id ?? "—"}</td>
                  <td className="hidden max-w-[260px] truncate py-2 pr-3 sm:table-cell">{r.event_name ?? <span className="text-muted">{Number(r.error_count)} error(s)</span>}</td>
                  <td className="py-2 pr-3 font-mono text-[11px] text-muted">{r.mode}</td>
                  <td className="tabular py-2 pr-3 text-right font-mono text-[12px]">{Number(r.guest_count) || "—"}</td>
                  <td className="py-2 pr-3 font-mono text-[11px] text-muted">{fmtDateTime(r.started_at)}</td>
                  <td className="py-2">
                    <Link href={`/run/${r.id}`} className="font-mono text-[12px] text-basil hover:underline">
                      {r.id}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
