// The upload handler, mounted at /api/run, /api/upload, /api/process, /api/submit and POST /.
import { after } from "next/server";
import { extractInput } from "./input";
import { baseUrl, clientHash, json, text, wantsText, withBoundary } from "./http";
import { invalidText } from "./payload";
import { createRun } from "./runs";

export type AfterHook = (runId: string) => Promise<void>;
let afterHook: AfterHook | null = null;

/** Block D registers email delivery here so the upload path stays transport-agnostic. */
export function registerAfterCreate(hook: AfterHook) {
  afterHook = hook;
}

export const handleUpload = withBoundary(async (req: Request) => {
  const input = await extractInput(req);
  const result = await createRun(input, { base: baseUrl(req), client: clientHash(req), now: Date.now() });
  if (result.deliverRunId && afterHook) {
    const id = result.deliverRunId;
    const hook = afterHook;
    try {
      after(() => hook(id).catch((e) => console.error("[after] delivery failed", e)));
    } catch {
      // Outside a request scope (tests): deliver inline but never fail the upload.
      await hook(id).catch(() => undefined);
    }
  }
  if (wantsText(req)) {
    return text(result.payload.ok || result.payload.report ? result.payload.report : invalidText(result.payload), result.status);
  }
  return json(result.payload, result.status);
});

export const describeUpload = withBoundary(async (req: Request) => {
  const base = baseUrl(req);
  return json({
    ok: true,
    service: "Basil & Brass RSVP agent",
    usage: {
      endpoint: `${base}/api/run`,
      method: "POST",
      accepts: [
        "multipart/form-data — the first file part, any field name",
        "raw body — application/octet-stream or the xlsx mime type",
        'JSON — base64 under "file", "data", "content", "xlsx" or "base64"',
        'JSON / query — "url" pointing at a downloadable .xlsx',
      ],
      modes: {
        live: "default — real emails over the RSVP window",
        direct: "replies supplied inline (Replies sheet or JSON replies[]); resolves in-request; no email sent",
      },
      text_output: "send Accept: text/plain (or ?format=text) for the bare report block",
      sample: `${base}/api/sample.xlsx`,
    },
  });
}, 200);
