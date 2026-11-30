// Smoke test against a deployed URL.   npm run test:smoke -- https://basil-brass-rsvp-five.vercel.app
// Exits non-zero on the first failed check. Uses only reserved-domain fixtures, so it never
// emails a real address.
import { readFileSync } from "node:fs";
import path from "node:path";

const BASE = (process.argv[2] ?? process.env.SMOKE_URL ?? "https://basil-brass-rsvp-five.vercel.app").replace(/\/+$/, "");
const FIX = path.resolve(__dirname, "..", "tests", "fixtures");
const file = (n: string) => readFileSync(path.join(FIX, `${n}.xlsx`));

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
}

async function post(p: string, init: RequestInit) {
  const t = Date.now();
  const res = await fetch(`${BASE}${p}`, { method: "POST", ...init });
  const body = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely-typed JSON from the wire
  let json: Record<string, any> | null = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  return { status: res.status, body, json, ms: Date.now() - t, type: res.headers.get("content-type") ?? "" };
}

const SCENARIO = "G001 | ATTENDING | 0\nG002 | ATTENDING | 1\nG003 | DECLINED | 0\nG004 | NO_REPLY | 0\nG005 | WAITLISTED | 0\nG006 | DECLINED | 0\nG007 | ATTENDING | 2\nG008 | WAITLISTED | 0\n\nTOTAL HEADCOUNT: 6\n\nDIETARY REQUIREMENTS:\nNUT ALLERGY: 1\nVEGETARIAN: 1";

async function main() {
  console.log(`Smoke test → ${BASE}\n`);

  // Health
  const h = await fetch(`${BASE}/api/health`);
  const hj = await h.json().catch(() => null);
  check("GET /api/health → 200", h.status === 200, `got ${h.status}`);
  check("health: database reachable", hj?.database?.ok === true, JSON.stringify(hj?.database));
  console.log(`        deployed commit ${hj?.commit ?? "?"}`);

  // Landing page opens, no login wall
  const home = await fetch(`${BASE}/`);
  check("GET / → 200 (no login wall)", home.status === 200 && (await home.text()).includes("Basil"), `got ${home.status}`);

  // Valid, live, multipart
  const fd = new FormData();
  fd.append("guestlist", new Blob([file("valid-basic")]), "valid-basic.xlsx");
  const live = await post("/api/run", { body: fd });
  check("multipart valid upload → 200 OPEN live", live.status === 200 && live.json?.status === "OPEN" && live.json?.mode === "live", `${live.status} ${live.body.slice(0, 200)}`);
  check("live: persisted with run id + dashboard url", !!live.json?.run_id && !!live.json?.dashboard_url && live.json?.persisted === true, JSON.stringify({ run_id: live.json?.run_id, persisted: live.json?.persisted }));
  check(
    "live: report at t=0 is all NO_REPLY",
    live.json?.report === "G001 | NO_REPLY | 0\nG002 | NO_REPLY | 0\nG003 | NO_REPLY | 0\nG004 | NO_REPLY | 0\n\nTOTAL HEADCOUNT: 0\n\nDIETARY REQUIREMENTS:\nNONE",
    JSON.stringify(live.json?.report),
  );
  check("live: reserved recipients simulated, never sent", live.json?.emails?.simulated === 4 && !live.json?.emails?.pending, JSON.stringify(live.json?.emails));

  // Direct mode, raw binary, exact final report
  const direct = await post("/api/upload", { body: file("valid-with-replies"), headers: { "content-type": "application/octet-stream" } });
  check("raw binary + Replies sheet → direct, CLOSED", direct.status === 200 && direct.json?.mode === "direct" && direct.json?.status === "CLOSED", `${direct.status}`);
  check("direct: exact final report", direct.json?.report === SCENARIO, JSON.stringify(direct.json?.report));
  check("direct: total_headcount + dietary JSON", direct.json?.total_headcount === 6 && direct.json?.dietary?.["NUT ALLERGY"] === 1, JSON.stringify(direct.json?.dietary));

  // base64 JSON + text/plain
  const b64 = await post("/api/process", {
    body: JSON.stringify({ xlsx: file("valid-with-replies").toString("base64") }),
    headers: { "content-type": "application/json", accept: "text/plain" },
  });
  check("base64 JSON + Accept: text/plain → bare block", b64.status === 200 && b64.type.includes("text/plain") && b64.body === SCENARIO, b64.body.slice(0, 120));

  // POST / alias
  const root = await post("/", { body: file("valid-basic"), headers: { "content-type": "application/octet-stream" } });
  check("POST / reaches the handler", root.status === 200 && root.json?.lines?.length === 4, `${root.status} ${root.body.slice(0, 120)}`);

  // URL transport
  const viaUrl = await post("/api/submit", {
    body: JSON.stringify({ url: "https://raw.githubusercontent.com/varunagarwal-hub/basil-brass-rsvp/main/tests/fixtures/weird-headers.xlsx" }),
    headers: { "content-type": "application/json" },
  });
  check("url transport + weird headers → 200", viaUrl.status === 200 && viaUrl.json?.event_id === "EV-09", `${viaUrl.status} ${viaUrl.body.slice(0, 160)}`);

  // Invalid files
  const bad = await post("/api/run", { body: file("multi-error"), headers: { "content-type": "application/octet-stream" } });
  const codes = (bad.json?.errors ?? []).map((e: { code: string }) => e.code).sort();
  check("invalid upload → 400 INVALID", bad.status === 400 && bad.json?.status === "INVALID" && bad.json?.ok === false, `${bad.status}`);
  check(
    "invalid: every error reported at once",
    JSON.stringify(codes) === JSON.stringify(["DUPLICATE_GUEST_ID", "EVENT_NO_HOST_EMAIL", "GUEST_INVALID_EMAIL", "GUEST_NO_EMAIL", "GUEST_NO_ID", "INVALID_CAPACITY"]),
    JSON.stringify(codes),
  );
  check("invalid: host could not be notified (no host email)", /could not be notified/i.test(bad.json?.message ?? ""), bad.json?.message);
  for (const [f, code] of [
    ["missing-guests-sheet", "MISSING_SHEET_GUESTS"],
    ["empty-guest-list", "EMPTY_GUEST_LIST"],
    ["guest-no-email", "GUEST_NO_EMAIL"],
    ["no-host-email", "EVENT_NO_HOST_EMAIL"],
    ["not-an-xlsx", "NOT_AN_XLSX"],
  ] as const) {
    const r = await post("/api/run", { body: file(f), headers: { "content-type": "application/octet-stream" } });
    check(`${f} → 400 ${code}`, r.status === 400 && (r.json?.errors ?? []).some((e: { code: string }) => e.code === code), `${r.status} ${r.body.slice(0, 160)}`);
  }
  const empty = await post("/api/run", {});
  check("empty POST → 400 NO_FILE_PROVIDED", empty.status === 400 && empty.json?.errors?.[0]?.code === "NO_FILE_PROVIDED", `${empty.status}`);

  // Read endpoints
  if (live.json?.run_id) {
    const g = await fetch(`${BASE}/api/run/${live.json.run_id}`);
    const gj = await g.json().catch(() => null);
    check("GET /api/run/:id → same shape", g.status === 200 && gj?.run_id === live.json.run_id && Array.isArray(gj?.lines), `${g.status}`);
    const t = await fetch(`${BASE}/api/run/${direct.json?.run_id}/report.txt`);
    check("GET /api/run/:id/report.txt → bare block", t.status === 200 && (await t.text()) === SCENARIO, `${t.status}`);
    const dash = await fetch(`${BASE}/run/${live.json.run_id}`);
    check("dashboard page opens", dash.status === 200, `${dash.status}`);
  }
  const missing = await fetch(`${BASE}/api/run/doesnotexist`);
  check("unknown run id → 404 JSON (not a crash)", missing.status === 404, `${missing.status}`);

  const sample = await fetch(`${BASE}/api/sample.xlsx`);
  check("GET /api/sample.xlsx → xlsx", sample.status === 200 && (sample.headers.get("content-type") ?? "").includes("spreadsheet"), `${sample.status}`);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("smoke test crashed:", e);
  process.exit(1);
});
