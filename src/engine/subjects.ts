// Every subject starts with "[<event_id>] ". If the event id is unknown (malformed file),
// the prefix is omitted rather than printing "[undefined]".
import type { OutboundKind } from "./types";

export function subjectPrefix(eventId: string | null | undefined): string {
  const id = (eventId ?? "").trim();
  return id ? `[${id}] ` : "";
}

export function subjectFor(kind: OutboundKind, eventId: string | null | undefined, eventName: string | null | undefined, guestId?: string | null): string {
  const p = subjectPrefix(eventId);
  const name = (eventName ?? "").trim() || (eventId ?? "").trim() || "your event";
  switch (kind) {
    case "invite":
      return `${p}RSVP: ${name}`;
    case "reminder":
      return `${p}Reminder: RSVP for ${name}`;
    case "clarify":
      return `${p}Quick clarification: ${name}`;
    case "got_reply":
      return `${p}Got your reply: ${name}`;
    case "seat_confirm":
      return `${p}You're confirmed: ${name}`;
    case "waitlist":
      return `${p}Waitlist: ${name}`;
    case "escalation":
      return `${p}ESCALATION [${guestId ?? ""}]`;
    case "final":
      return `${p}Final headcount`;
    case "reject":
      return `${p}Upload rejected: errors found`;
  }
}
