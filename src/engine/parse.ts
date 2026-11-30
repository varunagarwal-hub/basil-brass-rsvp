// Bytes → RawWorkbook. Pure: no file system, no network.
import * as XLSX from "xlsx";
import { MAX_FILE_BYTES } from "../config";
import type { Issue, RawWorkbook } from "./types";

export type ParseOutcome = { ok: true; workbook: RawWorkbook } | { ok: false; error: Issue };

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // xlsx / xlsm / ods
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0]; // legacy .xls

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  if (bytes.length < magic.length) return false;
  return magic.every((b, i) => bytes[i] === b);
}

export function parseWorkbook(bytes: Uint8Array | null | undefined): ParseOutcome {
  if (!bytes || bytes.length === 0) {
    return {
      ok: false,
      error: { code: "NO_FILE_PROVIDED", severity: "error", message: "No file was provided. Upload the guest list as an .xlsx file." },
    };
  }
  if (bytes.length > MAX_FILE_BYTES) {
    return {
      ok: false,
      error: {
        code: "FILE_TOO_LARGE",
        severity: "error",
        message: `The file is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_FILE_BYTES / 1024 / 1024} MB.`,
      },
    };
  }
  if (!startsWith(bytes, ZIP_MAGIC) && !startsWith(bytes, OLE_MAGIC)) {
    return {
      ok: false,
      error: { code: "NOT_AN_XLSX", severity: "error", message: "The file is not an Excel workbook (.xlsx). Save it as an Excel workbook and upload again." },
    };
  }
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(bytes, { type: "array", cellDates: true, cellFormula: false, cellHTML: false, WTF: false });
  } catch {
    return {
      ok: false,
      error: { code: "NOT_AN_XLSX", severity: "error", message: "The file could not be read as an Excel workbook. It may be corrupt or password-protected." },
    };
  }
  if (!wb.SheetNames || wb.SheetNames.length === 0) {
    return {
      ok: false,
      error: { code: "NOT_AN_XLSX", severity: "error", message: "The workbook contains no sheets." },
    };
  }
  const sheets = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const rows = ws
      ? (XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null, blankrows: true }) as unknown[][])
      : [];
    let first_row = 1;
    try {
      if (ws?.["!ref"]) first_row = XLSX.utils.decode_range(ws["!ref"]).s.r + 1;
    } catch {
      first_row = 1;
    }
    return { name, rows, first_row };
  });
  return { ok: true, workbook: { sheets } };
}
