// Side-effect module: wires the email adapter into the transport-agnostic upload handler.
// After a live upload responds, its queued invitations are delivered (and the tick picks up
// anything left over).
import { db } from "@/db/client";
import { deliverRun } from "@/email/deliver";
import { registerAfterCreate } from "./handler";

registerAfterCreate(async (runId) => {
  const sql = await db();
  if (sql) await deliverRun(sql, runId);
});
