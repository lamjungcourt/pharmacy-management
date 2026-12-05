// ESLint (RC3): Next.js recommended rules + React hooks rules + TypeScript.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) });

export default [
  { ignores: ["node_modules/**", ".next/**", "next-env.d.ts", "dist/**", "release/**"] },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      // The existing code base uses `any` at API boundaries and test helpers on purpose;
      // flag it as a warning, not a build failure.
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", ignoreRestSiblings: true }],
      // Logos / QR codes are user-uploaded data URLs: next/image does not apply.
      "@next/next/no-img-element": "off",
      // Apostrophes / quotes in on-screen text render correctly in React; style only.
      "react/no-unescaped-entities": "warn",
    },
  },
];
