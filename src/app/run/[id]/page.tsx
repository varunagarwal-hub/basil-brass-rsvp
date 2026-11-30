// Run dashboard (minimal; the full live dashboard lands in block E).
import { headers } from "next/headers";
import { loadRunPayload } from "@/lib/runs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const h = await headers();
  const base = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host") ?? ""}`;
  let data: Awaited<ReturnType<typeof loadRunPayload>> | null = null;
  try {
    data = await loadRunPayload(id, base);
  } catch {
    data = null;
  }
  const p = data?.payload;
  if (!p) {
    return (
      <main className="mx-auto max-w-3xl p-8 font-sans">
        <h1 className="text-xl font-semibold">Run {id}</h1>
        <p className="mt-4 text-gray-600">{data?.status === 404 ? "No run with this id." : "This run could not be loaded right now."}</p>
      </main>
    );
  }
  return (
    <main className="mx-auto max-w-3xl p-8 font-sans">
      <h1 className="text-xl font-semibold">
        {p.event_name ?? "Run"} <span className="text-gray-500">[{p.event_id ?? "?"}]</span>
      </h1>
      <p className="mt-1 text-sm text-gray-600">
        {p.status} · {p.mode} mode · capacity {p.venue_capacity ?? "?"} · closes {p.closes_at ?? "—"}
      </p>
      {p.errors.length > 0 && (
        <ul className="mt-4 rounded border border-red-300 bg-red-50 p-4 text-sm text-red-800">
          {p.errors.map((e, i) => (
            <li key={i}>
              <b>{e.code}</b>: {e.message}
            </li>
          ))}
        </ul>
      )}
      {p.ok && <pre className="mt-6 rounded bg-gray-100 p-4 text-sm">{p.report}</pre>}
    </main>
  );
}
