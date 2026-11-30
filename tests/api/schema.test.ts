import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SCHEMA } from "@/db/schema";

describe("schema.sql", () => {
  it("matches the statements applied at runtime", () => {
    const file = readFileSync(path.resolve(__dirname, "../../src/db/schema.sql"), "utf8").replace(/\r\n/g, "\n");
    const expected = SCHEMA.map((s) => `${s};`).join("\n\n") + "\n";
    expect(file.split("\n").slice(3).join("\n")).toBe(expected);
  });
});
