import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    // The engine is pure: no I/O, no adapters, no clocks, no randomness.
    files: ["src/engine/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          { group: ["@/db/*", "@/email/*", "@/ai/*", "**/db/*", "**/email/*", "**/ai/*"], message: "src/engine must not import adapters (db/email/ai)." },
          { group: ["fs", "node:*", "http", "https", "net", "nodemailer", "resend", "@neondatabase/*", "@google/*"], message: "src/engine must stay free of I/O." },
        ],
      }],
      "no-restricted-syntax": ["error",
        { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: "Pass time in explicitly; the engine never reads the clock." },
        { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: "Pass time in explicitly; the engine never reads the clock." },
        { selector: "CallExpression[callee.object.name='Math'][callee.property.name='random']", message: "The engine is deterministic." },
      ],
    },
  },
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      "out/**",
      "build/**",
      "next-env.d.ts",
    ],
  },
];

export default eslintConfig;
