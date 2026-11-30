// Writes the xlsx fixtures used by unit, integration and smoke tests.
//   npm run fixtures
import * as XLSX from "xlsx";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const OUT = path.resolve(__dirname, "..", "tests", "fixtures");
mkdirSync(OUT, { recursive: true });

type Rows = unknown[][];
const GUEST_H = ["guest_id", "name", "email", "vip"];
const EVENT_H = ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"];
const REPLY_H = ["guest_id", "reply_text", "delay_minutes"];

function write(name: string, sheets: [string, Rows][]) {
  const wb = XLSX.utils.book_new();
  for (const [sheetName, rows] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheetName);
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  writeFileSync(path.join(OUT, `${name}.xlsx`), buf);
  console.log(`  ${name}.xlsx`);
}

const event = (over: Partial<Record<string, unknown>> = {}): Rows => [
  EVENT_H,
  [
    over.event_id ?? "EV-01",
    over.event_name ?? "Annual Client Dinner",
    over.venue_capacity ?? 60,
    over.host_email ?? "host@example.com",
    over.reminder_gap_minutes ?? 15,
    over.rsvp_window_minutes ?? 45,
  ],
];

const basicGuests: Rows = [
  GUEST_H,
  ["G001", "Neha Joshi", "neha.joshi@example.com", "Yes"],
  ["G002", "Arjun Mehta", "arjun.mehta@example.com", "No"],
  ["G003", "Priya Nair", "priya.nair@example.com", ""],
  ["G004", "Rohan Kapoor", "rohan.kapoor@example.com", "Yes"],
];

console.log(`Writing fixtures to ${OUT}`);

// ---------------------------------------------------------------- valid
write("valid-basic", [["Guests", basicGuests], ["Event", event()]]);

// The scenario asserted in tests/engine/scenario.test.ts.
write("valid-with-replies", [
  [
    "Guests",
    [
      GUEST_H,
      ["G001", "Neha Joshi", "neha@example.com", "Yes"],
      ["G002", "Arjun Mehta", "arjun@example.com", "No"],
      ["G003", "Priya Nair", "priya@example.com", "No"],
      ["G004", "Rohan Kapoor", "rohan@example.com", "Yes"],
      ["G005", "Meera Iyer", "meera@example.com", "No"],
      ["G006", "Kabir Shah", "kabir@example.com", "No"],
      ["G007", "Sana Khan", "sana@example.com", "Yes"],
      ["G008", "Dev Patel", "dev@example.com", "No"],
    ],
  ],
  ["Event", event({ event_id: "EV-02", event_name: "Founders Dinner", venue_capacity: 6 })],
  [
    "Replies",
    [
      REPLY_H,
      ["G002", "Count me in! Bringing my wife, she's vegetarian.", 2],
      ["G003", "Sorry, can't make it this time.", 5],
      ["G005", "maybe, let me check", 6],
      ["G006", "please stop emailing me", 8],
      ["G008", "Sure, I'll come alone. Vegan please.", 10],
      ["G005", "yes - 2 of us, both veg", 20],
      ["G001", "Yes, I'll be there. Nut allergy.", 30],
      ["G007", "haan aa raha hoon, +2", 40],
    ],
  ],
]);

const overGuests: Rows = [GUEST_H];
const overReplies: Rows = [REPLY_H];
for (let i = 1; i <= 10; i++) {
  const id = `G${String(i).padStart(3, "0")}`;
  overGuests.push([id, `Guest ${i}`, `guest${i}@example.com`, i === 9 ? "Yes" : "No"]);
  overReplies.push([id, i % 3 === 0 ? "Yes, plus one, both vegetarian" : "Yes, count me in", i]);
}
write("valid-over-capacity", [["Guests", overGuests], ["Event", event({ event_id: "EV-03", venue_capacity: 8 })], ["Replies", overReplies]]);

write("valid-all-vip", [
  [
    "Guests",
    [
      GUEST_H,
      ["V001", "Asha Rao", "asha@example.com", "Yes"],
      ["V002", "Vikram Sethi", "vikram@example.com", "yes"],
      ["V003", "Lina D'Souza", "lina@example.com", "TRUE"],
      ["V004", "Omar Farooq", "omar@example.com", "✓"],
    ],
  ],
  ["Event", event({ event_id: "EV-04", venue_capacity: 3 })],
  [
    "Replies",
    [
      REPLY_H,
      ["V001", "Will attend with my husband", 1],
      ["V002", "I'll be there", 2],
      ["V003", "Confirming, see you there", 3],
    ],
  ],
]);

write("weird-headers", [
  [
    "  GUEST LIST ",
    [
      ["Basil & Brass — guest roster"],
      [],
      ["Guest ID", "Full Name", "E-Mail Address", "VIP?", "Notes"],
      ["G001", "Neha Joshi", " Neha.Joshi@Example.com ", "y", "met at Diwali"],
      ["G002", "Arjun Mehta", "mailto:arjun@example.com", "", ""],
      ["G003", "Priya Nair", "Priya <priya@example.com>", "VIP", ""],
    ],
  ],
  [
    "event details",
    [
      ["EVENT-ID", "Event Name", "Venue Capacity", "HOST_EMAIL", "Reminder Gap (minutes)", "RSVP-Window-Minutes"],
      ["EV-09", "Offsite", "40", " host@example.com", "15 ", "45 minutes"],
    ],
  ],
]);

write("extra-sheets", [
  ["Instructions", [["Fill in the guest list and event sheets."], ["Do not rename columns."]]],
  ["Guests", basicGuests],
  ["Lookup", [["code", "meaning"], ["Y", "VIP"]]],
  ["Event", event()],
  ["Notes", [["anything"]]],
]);

write("shape-only", [
  ["Sheet1", basicGuests],
  ["Sheet2", event({ event_id: "EV-05" })],
]);

write("event-key-value", [
  ["Guests", basicGuests],
  [
    "Event",
    [
      ["event_id", "EV-06"],
      ["event_name", "Vertical Layout Dinner"],
      ["venue_capacity", 30],
      ["host_email", "host@example.com"],
      ["reminder_gap_minutes", 10],
      ["rsvp_window_minutes", 30],
    ],
  ],
]);

// ---------------------------------------------------------------- invalid
write("missing-guests-sheet", [["Event", event()]]);
write("missing-event-sheet", [["Guests", basicGuests]]);
write("empty-guest-list", [["Guests", [GUEST_H]], ["Event", event()]]);
write("guest-no-email", [
  ["Guests", [GUEST_H, ["G001", "Neha Joshi", "neha@example.com", "Yes"], ["G002", "Arjun Mehta", "", "No"]]],
  ["Event", event()],
]);
write("guest-invalid-email", [
  ["Guests", [GUEST_H, ["G001", "Neha Joshi", "neha.example.com", "Yes"], ["G002", "Arjun", "arjun@", "No"]]],
  ["Event", event()],
]);
write("guest-no-id", [["Guests", [GUEST_H, ["", "Neha Joshi", "neha@example.com", "Yes"]]], ["Event", event()]]);
write("no-host-email", [["Guests", basicGuests], ["Event", event({ host_email: "" })]]);
write("bad-host-email", [["Guests", basicGuests], ["Event", event({ host_email: "host at example dot com" })]]);
write("bad-capacity", [["Guests", basicGuests], ["Event", event({ venue_capacity: "sixty" })]]);
write("zero-capacity", [["Guests", basicGuests], ["Event", event({ venue_capacity: 0 })]]);
write("bad-window", [["Guests", basicGuests], ["Event", event({ rsvp_window_minutes: -5, reminder_gap_minutes: "soon" })]]);
write("no-event-id", [["Guests", basicGuests], ["Event", event({ event_id: "" })]]);
write("duplicate-ids", [
  ["Guests", [GUEST_H, ["G001", "Neha", "neha@example.com", "Yes"], ["G002", "Arjun", "arjun@example.com", ""], ["G001", "Neha again", "neha2@example.com", ""]]],
  ["Event", event()],
]);
write("missing-column", [
  ["Guests", [["guest_id", "name", "vip"], ["G001", "Neha", "Yes"]]],
  ["Event", [["event_id", "event_name", "venue_capacity", "host_email"], ["EV-01", "Dinner", 60, "host@example.com"]]],
]);
write("multi-error", [
  ["Guests", [GUEST_H, ["G001", "Neha", "", "Yes"], ["G001", "Dup", "dup@example.com", ""], ["", "No Id", "noid@example.com", ""], ["G004", "Bad", "bad@@x", ""]]],
  ["Event", event({ host_email: "", venue_capacity: -3 })],
]);

writeFileSync(path.join(OUT, "not-an-xlsx.xlsx"), "guest_id,name,email,vip\nG001,Neha,neha@example.com,Yes\n");
console.log("  not-an-xlsx.xlsx");
