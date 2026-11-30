// Downloadable input template (same layout as the provided BasilBrass_Input_Template.xlsx).
import * as XLSX from "xlsx";

export const runtime = "nodejs";
export const dynamic = "force-static";

export async function GET() {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["guest_id", "name", "email", "vip"],
      ["G001", "Neha Joshi", "neha.joshi@example.com", "Yes"],
      ["G002", "Arjun Mehta", "arjun.mehta@example.com", "No"],
      ["G003", "Priya Nair", "priya.nair@example.com", "No"],
      ["G004", "Rohan Kapoor", "rohan.kapoor@example.com", "Yes"],
    ]),
    "Guests",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"],
      ["EV-01", "Annual Client Dinner", 60, "host@example.com", 15, 45],
    ]),
    "Event",
  );
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": 'attachment; filename="BasilBrass_Input_Template.xlsx"',
    },
  });
}
