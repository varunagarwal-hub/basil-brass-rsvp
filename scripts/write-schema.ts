// Regenerates src/db/schema.sql from src/db/schema.ts.   npx tsx scripts/write-schema.ts
import { writeFileSync } from "node:fs";
import path from "node:path";
import { SCHEMA, SCHEMA_VERSION } from "../src/db/schema";

const header = `-- Basil & Brass RSVP — database schema (version ${SCHEMA_VERSION}).\n-- Generated from src/db/schema.ts by scripts/write-schema.ts; applied automatically on first DB touch.\n\n`;
writeFileSync(path.resolve(__dirname, "../src/db/schema.sql"), header + SCHEMA.map((s) => `${s};`).join("\n\n") + "\n");
console.log("wrote src/db/schema.sql");
