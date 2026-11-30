// Extracts the uploaded workbook from whatever transport the caller used:
//   1. multipart/form-data — the first file part, whatever its field name
//   2. a raw binary body (octet-stream, an xlsx mime type, or no content type at all)
//   3. JSON with base64 under file / data / content / xlsx / base64 (data: URLs accepted)
//   4. a `url` (JSON field, form field or query param) pointing at a downloadable file
// Never throws: problems come back as an Issue with a stable code.
import { MAX_FILE_BYTES } from "@/config";
import type { Issue } from "@/engine/types";

export type RequestedMode = "live" | "direct" | null;

export interface JsonReply {
  guest_id: string;
  reply_text: string;
  delay_minutes: number | null;
}

export interface ExtractedInput {
  bytes: Uint8Array | null;
  fileName: string | null;
  mode: RequestedMode;
  replies: JsonReply[] | null;
  transport: "multipart" | "binary" | "json-base64" | "url" | "none";
  error: Issue | null;
}

const BASE64_KEYS = ["file", "data", "content", "xlsx", "base64", "workbook", "attachment", "body"];

function parseMode(v: unknown): RequestedMode {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "direct" || s === "test" || s === "sync" || s === "simulate") return "direct";
  if (s === "live" || s === "email" || s === "real") return "live";
  return null;
}

function decodeBase64(s: string): Uint8Array | null {
  let v = s.trim();
  const comma = v.indexOf(",");
  if (v.startsWith("data:") && comma > 0) v = v.slice(comma + 1);
  v = v.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v) || v.length < 8) return null;
  try {
    const buf = Buffer.from(v, "base64");
    return buf.length > 0 ? new Uint8Array(buf) : null;
  } catch {
    return null;
  }
}

function parseReplies(v: unknown): JsonReply[] | null {
  let arr = v;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr)) return null;
  const out: JsonReply[] = [];
  for (const r of arr) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const id = String(o.guest_id ?? o.guestId ?? o.id ?? "").trim();
    const text = String(o.reply_text ?? o.replyText ?? o.reply ?? o.text ?? o.message ?? "");
    const d = Number(o.delay_minutes ?? o.delayMinutes ?? o.delay ?? o.minutes ?? NaN);
    if (id) out.push({ guest_id: id, reply_text: text, delay_minutes: Number.isFinite(d) && d >= 0 ? d : null });
  }
  return out;
}

const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.internal|.*\.local|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|\[?f[cd][0-9a-f]{2}:.*|metadata\.google\.internal)$/i;

async function fetchUrl(raw: string): Promise<{ bytes: Uint8Array | null; fileName: string | null; error: Issue | null }> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { bytes: null, fileName: null, error: { code: "INVALID_URL", severity: "error", message: `"${raw}" is not a valid URL.` } };
  }
  if (!/^https?:$/.test(u.protocol) || PRIVATE_HOST.test(u.hostname)) {
    return { bytes: null, fileName: null, error: { code: "INVALID_URL", severity: "error", message: "Only public http(s) URLs can be fetched." } };
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    const res = await fetch(u, { signal: ctrl.signal, redirect: "follow" });
    clearTimeout(timer);
    if (!res.ok) {
      return { bytes: null, fileName: null, error: { code: "URL_FETCH_FAILED", severity: "error", message: `Fetching the file URL returned HTTP ${res.status}.` } };
    }
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > MAX_FILE_BYTES) {
      return { bytes: null, fileName: null, error: { code: "FILE_TOO_LARGE", severity: "error", message: `The file at the URL is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.` } };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const fileName = decodeURIComponent(u.pathname.split("/").pop() || "") || null;
    return { bytes, fileName, error: null };
  } catch (e) {
    return { bytes: null, fileName: null, error: { code: "URL_FETCH_FAILED", severity: "error", message: `Could not fetch the file URL (${(e as Error).name === "AbortError" ? "timed out" : "network error"}).` } };
  }
}

export async function extractInput(req: Request): Promise<ExtractedInput> {
  const url = new URL(req.url);
  const qMode = parseMode(url.searchParams.get("mode"));
  const qUrl = url.searchParams.get("url") ?? url.searchParams.get("file_url");
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  const base: ExtractedInput = { bytes: null, fileName: null, mode: qMode, replies: null, transport: "none", error: null };

  // `curl --data-binary @file.xlsx` labels raw bytes as x-www-form-urlencoded: sniff first.
  if (ct.includes("application/x-www-form-urlencoded")) {
    let body: Uint8Array;
    try {
      body = new Uint8Array(await req.arrayBuffer());
    } catch {
      body = new Uint8Array();
    }
    if (body.length >= 4 && (body[0] === 0x50 || body[0] === 0xd0)) {
      return { ...base, transport: "binary", bytes: body, fileName: req.headers.get("x-filename") };
    }
    const params = new URLSearchParams(Buffer.from(body).toString("utf8"));
    const mode = parseMode(params.get("mode")) ?? qMode;
    const replies = parseReplies(params.get("replies"));
    for (const k of BASE64_KEYS) {
      const v = params.get(k);
      if (v) {
        const bytes = decodeBase64(v);
        if (bytes) return { ...base, mode, replies, transport: "json-base64", bytes };
      }
    }
    const fUrl = params.get("url") ?? qUrl;
    if (fUrl) {
      const f = await fetchUrl(fUrl);
      return { ...base, mode, replies, transport: "url", bytes: f.bytes, fileName: f.fileName, error: f.error };
    }
    if (body.length > 0) {
      const asText = Buffer.from(body).toString("utf8").trim();
      const bytes = /^(data:[^,]*,)?UEsDB/.test(asText) ? decodeBase64(asText) : null;
      if (bytes) return { ...base, transport: "json-base64", bytes };
      return { ...base, transport: "binary", bytes: body };
    }
    return { ...base, mode, replies, error: { code: "NO_FILE_PROVIDED", severity: "error", message: "No file was provided." } };
  }

  // 1. multipart
  if (ct.includes("multipart/form-data")) {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return { ...base, error: { code: "NO_FILE_PROVIDED", severity: "error", message: "The form upload could not be read." } };
    }
    let file: File | null = null;
    let textPayload: string | null = null;
    for (const [key, value] of form.entries()) {
      if (typeof value !== "string") {
        if (!file && value.size > 0) file = value;
      } else if (!textPayload && BASE64_KEYS.includes(key.toLowerCase())) {
        textPayload = value;
      }
    }
    const mode = parseMode(form.get("mode")) ?? qMode;
    const replies = parseReplies(form.get("replies"));
    if (file) {
      return { ...base, mode, replies, transport: "multipart", bytes: new Uint8Array(await file.arrayBuffer()), fileName: file.name || null };
    }
    if (textPayload) {
      const bytes = decodeBase64(textPayload);
      if (bytes) return { ...base, mode, replies, transport: "json-base64", bytes };
    }
    const fUrl = (form.get("url") as string | null) ?? qUrl;
    if (fUrl) {
      const f = await fetchUrl(fUrl);
      return { ...base, mode, replies, transport: "url", bytes: f.bytes, fileName: f.fileName, error: f.error };
    }
    return { ...base, mode, replies, error: { code: "NO_FILE_PROVIDED", severity: "error", message: "The form contained no file. Attach the guest list .xlsx." } };
  }

  // Read the body once; decide by content type and by sniffing.
  let body: Uint8Array;
  try {
    body = new Uint8Array(await req.arrayBuffer());
  } catch {
    body = new Uint8Array();
  }

  const firstChar = body.length > 0 ? String.fromCharCode(body[0]) : "";
  const looksJson = ct.includes("json") || firstChar === "{" || firstChar === "[" || firstChar === '"';

  // 3/4. JSON
  if (looksJson && body.length > 0) {
    let parsed: unknown = undefined;
    try {
      parsed = JSON.parse(Buffer.from(body).toString("utf8"));
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      if (typeof parsed === "string") {
        const bytes = decodeBase64(parsed);
        return bytes
          ? { ...base, transport: "json-base64", bytes }
          : { ...base, error: { code: "NOT_AN_XLSX", severity: "error", message: "The JSON body is a string but not base64-encoded file content." } };
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const o = parsed as Record<string, unknown>;
        const lower = new Map(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
        const mode = parseMode(lower.get("mode")) ?? qMode;
        const replies = parseReplies(lower.get("replies"));
        const fileName = typeof lower.get("filename") === "string" ? (lower.get("filename") as string) : typeof lower.get("name") === "string" ? (lower.get("name") as string) : null;
        for (const k of BASE64_KEYS) {
          const v = lower.get(k);
          if (typeof v === "string" && v.length > 0 && !/^https?:\/\//i.test(v)) {
            const bytes = decodeBase64(v);
            if (bytes) return { ...base, mode, replies, transport: "json-base64", bytes, fileName };
            return { ...base, mode, replies, error: { code: "NOT_AN_XLSX", severity: "error", message: `The "${k}" field is not valid base64-encoded file content.` } };
          }
          // { file: { data: "...", name: "x.xlsx" } }
          if (v && typeof v === "object" && !Array.isArray(v)) {
            const inner = v as Record<string, unknown>;
            const s = inner.data ?? inner.content ?? inner.base64;
            if (typeof s === "string") {
              const bytes = decodeBase64(s);
              if (bytes) return { ...base, mode, replies, transport: "json-base64", bytes, fileName: typeof inner.name === "string" ? inner.name : fileName };
            }
          }
        }
        const jUrl = (["url", "file_url", "fileurl", "link", "href"].map((k) => lower.get(k)).find((v) => typeof v === "string") as string | undefined) ??
          (typeof lower.get("file") === "string" && /^https?:\/\//i.test(lower.get("file") as string) ? (lower.get("file") as string) : undefined) ??
          qUrl ??
          undefined;
        if (jUrl) {
          const f = await fetchUrl(jUrl);
          return { ...base, mode, replies, transport: "url", bytes: f.bytes, fileName: f.fileName ?? fileName, error: f.error };
        }
        return { ...base, mode, replies, error: { code: "NO_FILE_PROVIDED", severity: "error", message: `The JSON body had no file. Send base64 under one of: ${BASE64_KEYS.slice(0, 5).join(", ")} — or a "url".` } };
      }
    }
  }

  // 2. raw binary (also catches a base64 text body)
  if (body.length > 0) {
    if (body[0] === 0x50 || body[0] === 0xd0) return { ...base, transport: "binary", bytes: body, fileName: req.headers.get("x-filename") };
    const asText = Buffer.from(body.subarray(0, Math.min(body.length, MAX_FILE_BYTES * 2))).toString("utf8").trim();
    if (/^(data:[^,]*,)?UEsDB/.test(asText)) {
      const bytes = decodeBase64(asText);
      if (bytes) return { ...base, transport: "json-base64", bytes };
    }
    return { ...base, transport: "binary", bytes: body, fileName: req.headers.get("x-filename") };
  }

  if (qUrl) {
    const f = await fetchUrl(qUrl);
    return { ...base, transport: "url", bytes: f.bytes, fileName: f.fileName, error: f.error };
  }

  return { ...base, error: { code: "NO_FILE_PROVIDED", severity: "error", message: "No file was provided. POST the guest list .xlsx as multipart form data, a raw body, base64 JSON, or a url." } };
}
