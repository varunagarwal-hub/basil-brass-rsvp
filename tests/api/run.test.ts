// Integration tests: call the real route handlers with real Request objects. DATABASE_URL is
// unset here, which also exercises the degrade-don't-crash path (persisted: false).
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { POST as runPOST, GET as runGET } from "@/app/api/run/route";
import { POST as uploadPOST } from "@/app/api/upload/route";
import { POST as processPOST } from "@/app/api/process/route";
import { POST as submitPOST } from "@/app/api/submit/route";
import { GET as healthGET } from "@/app/api/health/route";
import { GET as sampleGET } from "@/app/api/sample.xlsx/route";
import { middleware } from "@/middleware";
import { NextRequest } from "next/server";

const FIX = path.resolve(__dirname, "..", "fixtures");
const bytes = (name: string) => readFileSync(path.join(FIX, `${name}.xlsx`));
const B = "http://test.local";

beforeAll(() => {
  delete process.env.DATABASE_URL;
});

async function call(handler: (r: Request) => Promise<Response>, init: RequestInit & { url?: string }) {
  const res = await handler(new Request(init.url ?? `${B}/api/run`, { method: "POST", ...init }));
  const body = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  return { status: res.status, type: res.headers.get("content-type") ?? "", body, json };
}

const multipart = (name: string, field = "file") => {
  const fd = new FormData();
  fd.append("note", "hello");
  fd.append(field, new Blob([bytes(name)]), `${name}.xlsx`);
  return { body: fd };
};
const raw = (name: string, type = "application/octet-stream") => ({ body: bytes(name), headers: { "content-type": type } });
const b64 = (name: string, key = "file", extra: Record<string, unknown> = {}) => ({
  body: JSON.stringify({ [key]: bytes(name).toString("base64"), ...extra }),
  headers: { "content-type": "application/json" },
});

const SCENARIO_REPORT = [
  "G001 | ATTENDING | 0",
  "G002 | ATTENDING | 1",
  "G003 | DECLINED | 0",
  "G004 | NO_REPLY | 0",
  "G005 | WAITLISTED | 0",
  "G006 | DECLINED | 0",
  "G007 | ATTENDING | 2",
  "G008 | WAITLISTED | 0",
  "",
  "TOTAL HEADCOUNT: 6",
  "",
  "DIETARY REQUIREMENTS:",
  "NUT ALLERGY: 1",
  "VEGETARIAN: 1",
].join("\n");

describe("transports", () => {
  it("multipart: first file part regardless of field name", async () => {
    for (const field of ["file", "upload", "guestlist", "x"]) {
      const r = await call(runPOST, multipart("template", field));
      expect(r.status).toBe(200);
      expect(r.json?.lines).toEqual(["G001 | NO_REPLY | 0"]);
    }
  });

  it("raw binary body with several content types (and none)", async () => {
    for (const t of ["application/octet-stream", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/x-www-form-urlencoded" /* curl --data-binary default */, "text/plain", ""]) {
      const r = await call(runPOST, { body: bytes("template"), headers: t ? { "content-type": t } : {} });
      expect(r.status, t).toBe(200);
      expect(r.json?.event_id).toBe("EV-01");
    }
  });

  it("base64 JSON under every accepted key, including data: URLs", async () => {
    for (const key of ["file", "data", "content", "xlsx", "base64"]) {
      const r = await call(runPOST, b64("template", key));
      expect(r.status, key).toBe(200);
      expect(r.json?.ok).toBe(true);
    }
    const dataUrl = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${bytes("template").toString("base64")}`;
    const r = await call(runPOST, { body: JSON.stringify({ file: dataUrl }), headers: { "content-type": "application/json" } });
    expect(r.status).toBe(200);
  });

  it("a bare base64 text body", async () => {
    const r = await call(runPOST, { body: bytes("template").toString("base64"), headers: { "content-type": "text/plain" } });
    expect(r.status).toBe(200);
  });

  it("url transport rejects private addresses", async () => {
    const r = await call(runPOST, { body: JSON.stringify({ url: "http://127.0.0.1/x.xlsx" }), headers: { "content-type": "application/json" } });
    expect(r.status).toBe(400);
    expect((r.json?.errors as { code: string }[])[0].code).toBe("INVALID_URL");
  });

  it("aliases share the handler", async () => {
    for (const h of [uploadPOST, processPOST, submitPOST]) {
      const r = await call(h, raw("template"));
      expect(r.status).toBe(200);
      expect(r.json?.lines).toEqual(["G001 | NO_REPLY | 0"]);
    }
  });

  it("POST / is rewritten to /api/run; GET / is left alone", () => {
    const post = middleware(new NextRequest(`${B}/`, { method: "POST" }));
    expect(post.headers.get("x-middleware-rewrite")).toBe(`${B}/api/run`);
    const get = middleware(new NextRequest(`${B}/`, { method: "GET" }));
    expect(get.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("GET /api/run describes usage", async () => {
    const res = await runGET(new Request(`${B}/api/run`));
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });
});

describe("response shape", () => {
  it("live mode at t=0: every guest NO_REPLY, total 0, full shape present", async () => {
    const r = await call(runPOST, raw("valid-basic"));
    expect(r.status).toBe(200);
    const j = r.json as Record<string, unknown>;
    for (const k of ["ok", "status", "run_id", "dashboard_url", "event_id", "event_name", "venue_capacity", "closes_at", "guests", "lines", "total_headcount", "dietary", "report", "errors", "warnings"]) {
      expect(j, k).toHaveProperty(k);
    }
    expect(j.status).toBe("OPEN");
    expect(j.mode).toBe("live");
    expect(j.total_headcount).toBe(0);
    expect(j.report).toBe("G001 | NO_REPLY | 0\nG002 | NO_REPLY | 0\nG003 | NO_REPLY | 0\nG004 | NO_REPLY | 0\n\nTOTAL HEADCOUNT: 0\n\nDIETARY REQUIREMENTS:\nNONE");
    expect(j.persisted).toBe(false);
    expect((j.warnings as { code: string }[]).map((w) => w.code)).toEqual(expect.arrayContaining(["DB_UNAVAILABLE", "RESERVED_RECIPIENTS_SIMULATED"]));
  });

  it("a Replies sheet switches to direct mode and returns the final report", async () => {
    const r = await call(runPOST, raw("valid-with-replies"));
    expect(r.status).toBe(200);
    expect(r.json?.mode).toBe("direct");
    expect(r.json?.status).toBe("CLOSED");
    expect(r.json?.report).toBe(SCENARIO_REPORT);
    expect(r.json?.total_headcount).toBe(6);
    expect(r.json?.dietary).toEqual({ "NUT ALLERGY": 1, VEGETARIAN: 1 });
    expect((r.json?.lines as string[])[0]).toBe("G001 | ATTENDING | 0");
    expect((r.json?.guests as { guest_id: string; status: string; vip: boolean }[])[6]).toMatchObject({ guest_id: "G007", status: "ATTENDING", vip: true, plus_ones: 2, total_seats: 3 });
  });

  it("Accept: text/plain returns the bare block", async () => {
    const r = await call(runPOST, { ...raw("valid-with-replies"), headers: { "content-type": "application/octet-stream", accept: "text/plain" } });
    expect(r.status).toBe(200);
    expect(r.type).toContain("text/plain");
    expect(r.body).toBe(SCENARIO_REPORT);
  });

  it("?format=text also returns the bare block", async () => {
    const r = await call(runPOST, { ...raw("valid-with-replies"), url: `${B}/api/run?format=text` });
    expect(r.body).toBe(SCENARIO_REPORT);
  });

  it("mode=direct via query, JSON replies array", async () => {
    const r = await call(runPOST, b64("valid-basic", "file", { mode: "direct", replies: [{ guest_id: "G002", reply_text: "yes! 2 of us, both vegan" }, { guest_id: "nope", reply_text: "yes" }] }));
    expect(r.json?.mode).toBe("direct");
    expect(r.json?.lines).toEqual(["G001 | NO_REPLY | 0", "G002 | ATTENDING | 1", "G003 | NO_REPLY | 0", "G004 | NO_REPLY | 0"]);
    expect(r.json?.dietary).toEqual({ VEGAN: 2 });
    expect((r.json?.warnings as { code: string }[]).map((w) => w.code)).toContain("REPLY_UNKNOWN_GUEST");
  });

  it("explicit mode=live ignores a Replies sheet with a warning", async () => {
    const r = await call(runPOST, { ...raw("valid-with-replies"), url: `${B}/api/run?mode=live` });
    expect(r.json?.mode).toBe("live");
    expect(r.json?.total_headcount).toBe(0);
    expect((r.json?.warnings as { code: string }[]).map((w) => w.code)).toContain("REPLIES_IGNORED_IN_LIVE_MODE");
  });

  it("tolerant parsing end to end", async () => {
    for (const f of ["weird-headers", "extra-sheets", "shape-only", "event-key-value", "valid-all-vip", "valid-over-capacity"]) {
      const r = await call(runPOST, raw(f));
      expect(r.status, f).toBe(200);
      expect(r.json?.ok, f).toBe(true);
    }
  });
});

describe("validation failures → 400 with structured errors", () => {
  const cases: [string, string][] = [
    ["missing-guests-sheet", "MISSING_SHEET_GUESTS"],
    ["missing-event-sheet", "MISSING_SHEET_EVENT"],
    ["empty-guest-list", "EMPTY_GUEST_LIST"],
    ["guest-no-email", "GUEST_NO_EMAIL"],
    ["guest-invalid-email", "GUEST_INVALID_EMAIL"],
    ["guest-no-id", "GUEST_NO_ID"],
    ["no-host-email", "EVENT_NO_HOST_EMAIL"],
    ["bad-host-email", "EVENT_INVALID_HOST_EMAIL"],
    ["bad-capacity", "INVALID_CAPACITY"],
    ["zero-capacity", "INVALID_CAPACITY"],
    ["bad-window", "INVALID_RSVP_WINDOW"],
    ["no-event-id", "EVENT_NO_ID"],
    ["duplicate-ids", "DUPLICATE_GUEST_ID"],
    ["missing-column", "MISSING_COLUMN"],
    ["not-an-xlsx", "NOT_AN_XLSX"],
  ];
  for (const [fixture, code] of cases) {
    it(`${fixture} → 400 ${code}`, async () => {
      const r = await call(runPOST, raw(fixture));
      expect(r.status).toBe(400);
      expect(r.json?.ok).toBe(false);
      expect(r.json?.status).toBe("INVALID");
      expect((r.json?.errors as { code: string }[]).map((e) => e.code)).toContain(code);
      expect(typeof r.json?.message).toBe("string");
      expect(r.json?.lines).toEqual([]);
    });
  }

  it("no host email: says plainly the host could not be notified", async () => {
    const r = await call(runPOST, raw("no-host-email"));
    expect(r.json?.message).toMatch(/host could not be notified/i);
    expect(r.json?.host_notified).toBe(false);
  });

  it("multi-error reports everything at once", async () => {
    const r = await call(runPOST, raw("multi-error"));
    expect((r.json?.errors as unknown[]).length).toBe(6);
  });

  it("no file at all → 400 NO_FILE_PROVIDED", async () => {
    for (const init of [{}, { body: "", headers: { "content-type": "application/octet-stream" } }, { body: "{}", headers: { "content-type": "application/json" } }, { body: new FormData() }]) {
      const r = await call(runPOST, init as RequestInit);
      expect(r.status).toBe(400);
      expect((r.json?.errors as { code: string }[])[0].code).toBe("NO_FILE_PROVIDED");
    }
  });

  it("invalid + Accept: text/plain → readable error text, 400", async () => {
    const r = await call(runPOST, { ...raw("multi-error"), headers: { "content-type": "application/octet-stream", accept: "text/plain" } });
    expect(r.status).toBe(400);
    expect(r.body).toMatch(/^UPLOAD REJECTED: 6 problem/);
  });

  it("never a 500: random bytes, truncated zips, junk JSON", async () => {
    const good = bytes("valid-basic");
    const inputs: RequestInit[] = [
      { body: good.subarray(0, 200), headers: { "content-type": "application/octet-stream" } },
      { body: Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(3000, 7)]), headers: { "content-type": "application/octet-stream" } },
      { body: "{not json", headers: { "content-type": "application/json" } },
      { body: JSON.stringify({ file: 12345 }), headers: { "content-type": "application/json" } },
      { body: JSON.stringify([1, 2, 3]), headers: { "content-type": "application/json" } },
      { body: "null", headers: { "content-type": "application/json" } },
    ];
    let seed = 7;
    for (let i = 0; i < 10; i++) {
      const buf = Buffer.alloc(500 + i * 97);
      for (let k = 0; k < buf.length; k++) buf[k] = (seed = (seed * 1103515245 + 12345) & 0xff);
      inputs.push({ body: buf, headers: { "content-type": "application/octet-stream" } });
    }
    for (const init of inputs) {
      const r = await call(runPOST, init);
      expect(r.status).toBeLessThan(500);
      expect(r.json).not.toBeNull();
    }
  });
});

describe("other endpoints", () => {
  it("health always answers 200, even without a database", async () => {
    const res = await healthGET();
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.database.ok).toBe(false);
  });

  it("sample.xlsx is a valid template", async () => {
    const res = await sampleGET();
    const r = await call(runPOST, { body: new Uint8Array(await res.arrayBuffer()), headers: { "content-type": "application/octet-stream" } });
    expect(r.status).toBe(200);
    expect(r.json?.lines).toHaveLength(4);
  });
});
