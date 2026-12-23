// ESLint 9 flat config. eslint-config-next 16 ships native flat configs.
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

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
  ...nextVitals,
  ...nextTs,
  {
    // eslint-config-next 16 bundles eslint-plugin-react-hooks 7, whose React
    // Compiler rules only matter when the compiler is enabled (it is not; see
    // next.config.mjs). Loading data in an effect and the "latest callback"
    // ref are the documented React 19 patterns used across these pages.
    rules: {
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/refs": "off",
      "react-hooks/preserve-manual-memoization": "off",
    },
  },
];

export default config;
