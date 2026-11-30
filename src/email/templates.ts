// Plain-text email bodies. Warm, short, human; no marketing tone. Subjects come from the
// engine (subjects.ts) so the "[<event_id>] " prefix rule lives in one place.
import { dietaryLabel } from "@/engine/report";
import type { EventInfo, GuestRun, Issue, OutboundKind } from "@/engine/types";

const SIGN = "Warmly,\nThe Basil & Brass team";
const STOP = "Reply STOP and we won't email you again about this event.";

export function formatIST(ms: number): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(ms)) + " IST";
}

function firstName(g: Pick<GuestRun, "name">): string {
  const n = (g.name ?? "").trim().split(/\s+/)[0];
  return n || "there";
}

function dietLine(g: GuestRun): string {
  const tags = Object.entries(g.dietary).filter(([, n]) => (n ?? 0) > 0);
  if (tags.length === 0) return "no dietary requirements";
  return tags.map(([t, n]) => (n && n > 1 ? `${dietaryLabel(t).toLowerCase()} ×${n}` : dietaryLabel(t).toLowerCase())).join(", ");
}

function party(g: GuestRun): string {
  return g.plus_ones === 0 ? "just you" : `you plus ${g.plus_ones} (${1 + g.plus_ones} seats)`;
}

export interface TemplateContext {
  kind: OutboundKind;
  event: EventInfo;
  closesAt: number;
  guest: GuestRun | null;
  /** Final report block (final email body). */
  report?: string;
  /** Escalation details. */
  vip?: GuestRun | null;
  /** Validation errors (reject email). */
  errors?: Issue[];
  reminderNumber?: number;
}

export function renderBody(c: TemplateContext): string {
  const ev = c.event;
  const by = formatIST(c.closesAt);
  const g = c.guest;
  switch (c.kind) {
    case "invite":
      return [
        `Hi ${g ? firstName(g) : "there"},`,
        "",
        `You're invited to ${ev.event_name}. We're putting the final numbers together and would love to hear from you by ${by}.`,
        "",
        "Could you just reply to this email and let us know:",
        "  1. Are you coming?",
        "  2. Are you bringing anyone? (If so, how many?)",
        "  3. Any dietary requirements we should know about?",
        "",
        `No forms — just reply in your own words, e.g. "Yes, bringing my wife, she's vegetarian".`,
        "",
        SIGN,
        "",
        STOP,
      ].join("\n");

    case "reminder":
      return [
        `Hi ${g ? firstName(g) : "there"},`,
        "",
        `A gentle nudge about ${ev.event_name} — we haven't heard back yet and replies close at ${by}.`,
        "",
        "A one-line reply is perfect: are you coming, are you bringing anyone, and any dietary requirements?",
        "",
        c.reminderNumber === 2 ? "This is the last reminder we'll send." : "",
        SIGN,
        "",
        STOP,
      ]
        .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
        .join("\n");

    case "clarify":
      return [
        `Hi ${g ? firstName(g) : "there"},`,
        "",
        `Thanks for getting back to us about ${ev.event_name}! We weren't quite sure from your reply whether you'll be joining, so we'd rather ask than guess.`,
        "",
        "Could you reply with a simple yes or no, plus:",
        "  • how many people in total (including you), and",
        "  • any dietary requirements?",
        "",
        `We'll only ask this once. If we can't tell by ${by}, we'll have to count you as not attending.`,
        "",
        SIGN,
        "",
        STOP,
      ].join("\n");

    case "got_reply":
      if (!g) return "";
      return [
        `Hi ${firstName(g)},`,
        "",
        `Thanks — we've got your reply for ${ev.event_name}. Here's what we've noted:`,
        "",
        `  Attending: yes`,
        `  Party: ${party(g)}`,
        `  Dietary: ${dietLine(g)}`,
        "",
        `Seats are confirmed once replies close at ${by}; we'll email you then to confirm your place. If anything above is wrong, just reply and tell us.`,
        "",
        SIGN,
        "",
        STOP,
      ].join("\n");

    case "seat_confirm":
      if (!g) return "";
      return [
        `Hi ${firstName(g)},`,
        "",
        `Good news — you're confirmed for ${ev.event_name}.`,
        "",
        `  Seats reserved: ${1 + g.plus_ones} (${party(g)})`,
        `  Dietary noted: ${dietLine(g)}`,
        "",
        "We're looking forward to seeing you. If your plans change, please reply and let us know so we can give the seat to someone else.",
        "",
        SIGN,
      ].join("\n");

    case "waitlist":
      if (!g) return "";
      return [
        `Hi ${firstName(g)},`,
        "",
        `Thank you for replying about ${ev.event_name}. We're sorry: more people said yes than the venue can hold, and we weren't able to reserve ${g.plus_ones === 0 ? "a seat" : `${1 + g.plus_ones} seats`} for you.`,
        "",
        "You're on the waitlist, which means you are not currently confirmed to attend. Please don't plan to come unless we contact you again to offer a place.",
        "",
        "We know that's disappointing, and we're grateful you wanted to be there.",
        "",
        SIGN,
      ].join("\n");

    case "escalation": {
      const v = c.vip;
      return [
        `VIP escalation for ${ev.event_name} [${ev.event_id}].`,
        "",
        `${v?.guest_id ?? "A VIP"}${v?.name ? ` (${v.name}` : ""}${v?.email ? `, ${v.email})` : v?.name ? ")" : ""} has not given a clear reply by the time the RSVP window closed.`,
        "",
        v?.state === "CLARIFY_SENT"
          ? "They replied once, unclearly; we asked them to clarify and did not hear back."
          : `They received the invitation and ${v?.reminders_sent ?? 0} reminder(s) but did not reply.`,
        "",
        "They are NOT counted in the final headcount. Whether to follow up personally is your call.",
        "",
        "— Basil & Brass RSVP agent",
      ].join("\n");
    }

    case "final":
      // The body is exactly the report block, byte-identical to the dashboard and report.txt.
      return c.report ?? "";

    case "reject":
      return [
        `The guest list uploaded for ${ev.event_name || ev.event_id || "your event"} was rejected, and nothing was sent to any guest.`,
        "",
        `Problems found (${c.errors?.length ?? 0}):`,
        ...(c.errors ?? []).map((e) => `  • ${e.message}`),
        "",
        "Please fix these in the spreadsheet and upload it again.",
        "",
        "— Basil & Brass RSVP agent",
      ].join("\n");
  }
}
