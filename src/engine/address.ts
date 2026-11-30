// Email address helpers. Pure.

/**
 * Pull a bare address out of the forms people paste into spreadsheets:
 * "mailto:a@b.com", "Neha <a@b.com>", " a@b.com ".
 */
export function extractAddress(value: string): string {
  let v = value.trim();
  const angle = v.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (angle) v = angle[1];
  v = v.replace(/^mailto:/i, "").trim();
  return v;
}

/** RFC-ish: one @, non-empty local part, dotted domain, no spaces, sane lengths. */
export function isValidEmail(value: string): boolean {
  if (value.length > 254) return false;
  const m = value.match(/^([^\s@"(),:;<>[\]\\]+)@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)$/);
  if (!m) return false;
  const [, local, domain] = m;
  if (local.length > 64) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  const tld = domain.split(".").pop() ?? "";
  if (!/^[A-Za-z]{2,}$/.test(tld) && !/^xn--[A-Za-z0-9-]+$/.test(tld)) return false;
  return true;
}

const RESERVED_DOMAINS = ["example.com", "example.org", "example.net"];
const RESERVED_TLDS = ["test", "invalid", "example", "localhost"];

/**
 * True for addresses that must never receive real mail (RFC 2606 / RFC 6761 reserved
 * names). The system records these sends as "simulated" instead of sending them.
 */
export function isReservedAddress(address: string): boolean {
  const at = address.lastIndexOf("@");
  if (at < 0) return true;
  const domain = address.slice(at + 1).trim().toLowerCase().replace(/\.$/, "");
  if (!domain) return true;
  if (RESERVED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return true;
  const tld = domain.split(".").pop() ?? "";
  return RESERVED_TLDS.includes(tld);
}
