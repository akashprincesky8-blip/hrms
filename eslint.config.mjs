// ESLint 9 flat config. eslint-config-next 15 still ships legacy configs, so
// they are loaded through FlatCompat.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) });

const config = [
  {
    ignores: [
      ".next/**",
      ".next-*/**",
      "coverage/**",
      "public/sw.js",
      "next-env.d.ts",
      "node_modules/**",
      "test-results/**",
      "playwright-report/**",
      // Third-party, copied verbatim (never bundled, never edited) so the
      // on-device face engine can be imported at runtime instead of through
      // the bundler. Linting minified vendor code only produced 2k+ warnings.
      "public/vendor/**",
      "public/face-models/**",
    ],
  },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
];

export default config;
