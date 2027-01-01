import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import jsxA11y from "eslint-plugin-jsx-a11y";
import { a11yBaseline } from "./eslint-a11y-baseline.mjs";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Accessibility lint (docs/ui-guidelines.md). The plugin is already registered by eslint-config-next (6 rules);
  // this turns on the whole recommended set as errors. Existing violations are baselined in
  // eslint-a11y-baseline.mjs (per file, per rule), so CI stays green but a NEW violation, or a new file with
  // one, fails. Shrink the baseline as the per-screen work lands; never grow it.
  {
    files: ["**/*.{jsx,tsx}"],
    rules: { ...jsxA11y.flatConfigs.recommended.rules },
  },
  ...Object.entries(
    Object.entries(a11yBaseline).reduce((byRule, [file, rules]) => {
      for (const rule of rules) (byRule[rule] ??= []).push(file)
      return byRule
    }, {}),
  ).map(([rule, files]) => ({ files: files.map((f) => f.replace(/[\[\]()]/g, "\\$&")), rules: { [rule]: "off" } })),
  {
    files: ["app/api/**/*.{js,jsx,ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@/lib/auth/session-gates",
              message: "Route handlers must use production auth helpers from @/lib/auth/server, not session gate test helpers.",
            },
          ],
        },
      ],
    },
  },
  // The cart engine (lib/domain/cart) is switched off and may import IMS domain code; the rest of lib/ may not depend on it.
  // Flat config replaces a rule's options when a later block matches the same file, so a further no-restricted-imports
  // block for lib/ must carry this pattern too.
  {
    files: ["lib/**/*.{ts,tsx}"],
    ignores: ["lib/domain/cart/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/lib/domain/cart", "@/lib/domain/cart/**"],
              message: "IMS code may not depend on the cart engine. See docs/cart-engine.md.",
            },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Generated Prisma client code.
    "app/generated/prisma/**",
    // Archived connector implementations (archive/connectors/**). Not built, not
    // type-checked (tsconfig "exclude"), not linted, and not reachable from any active
    // code path -- see archive/connectors/README.md.
    "archive/**",
  ]),
]);

export default eslintConfig;
