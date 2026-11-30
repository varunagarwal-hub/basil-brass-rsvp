// Neon over HTTP (no TCP pool to exhaust on serverless). Returns null when no database is
// configured, so callers can degrade instead of crashing.
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { SCHEMA, SCHEMA_VERSION } from "./schema";

export type Sql = NeonQueryFunction<false, false>;

let client: Sql | null = null;
let schemaReady: Promise<void> | null = null;

export function sqlClient(): Sql | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  if (!client) client = neon(url);
  return client;
}

/** Applies the schema once per cold start. Safe to call concurrently. */
export async function db(): Promise<Sql | null> {
  const sql = sqlClient();
  if (!sql) return null;
  if (!schemaReady) {
    schemaReady = (async () => {
      try {
        const rows = (await sql.query(`SELECT value FROM app_meta WHERE key = 'schema_version'`)) as { value: string }[];
        if (rows[0]?.value === SCHEMA_VERSION) return;
      } catch {
        // app_meta does not exist yet: fall through and create everything.
      }
      for (const stmt of SCHEMA) {
        try {
          await sql.query(stmt);
        } catch (e) {
          // Two cold starts racing on CREATE OR REPLACE can collide; one retry settles it.
          await new Promise((r) => setTimeout(r, 250));
          await sql.query(stmt).catch(() => {
            throw e;
          });
        }
      }
      await sql.query(
        `INSERT INTO app_meta (key, value) VALUES ('schema_version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [SCHEMA_VERSION],
      );
    })().catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  await schemaReady;
  return sql;
}

/** Like db(), but throws a typed error when the database is not configured. */
export async function requireDb(): Promise<Sql> {
  const sql = await db();
  if (!sql) throw new DbUnavailable("DATABASE_URL is not configured");
  return sql;
}

export class DbUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbUnavailable";
  }
}
