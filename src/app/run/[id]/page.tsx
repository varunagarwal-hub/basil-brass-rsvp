// Run dashboard. Server-rendered with the first snapshot, then live-updated client-side.
import Link from "next/link";
import { headers } from "next/headers";
import { Dashboard } from "@/components/Dashboard";
import { Wordmark } from "@/components/ui";
import { loadActivity } from "@/lib/activity";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return { title: `Run ${id} — Basil & Brass` };
}

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const h = await headers();
  const base = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host") ?? ""}`;
  let result: Awaited<ReturnType<typeof loadActivity>> | null = null;
  try {
    result = await loadActivity(id, base);
  } catch {
    result = null;
  }
  if (!result?.data) {
    return (
      <main className="mx-auto max-w-[720px] px-6 py-10">
        <Wordmark small />
        <h1 className="mt-10 font-serif text-[28px]">Run {id}</h1>
        <p className="mt-2 text-muted">{result?.status === 404 ? "There is no run with this id." : "This run could not be loaded right now. Try again in a moment."}</p>
        <Link href="/" className="mt-4 inline-block font-mono text-[11px] text-basil underline underline-offset-2">
          ← Upload a guest list
        </Link>
      </main>
    );
  }
  return <Dashboard initial={result.data} runId={id} />;
}
