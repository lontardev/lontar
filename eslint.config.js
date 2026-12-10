import eslint from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default defineConfig(
  eslint.configs.recommended,
  {
    files: ["src/**/*.ts", "migrations/**/*.ts"],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // ignoreRestSiblings: the standard destructure-to-omit-a-key idiom
      // (`const { badKey, ...rest } = obj`) always leaves the omitted binding
      // "unused" — that binding's whole purpose is exclusion, not use.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
      // strict-type-checked forbids non-string template interpolation; numbers are safe
      // and common here (counts, durations). Flat config REPLACES a rule's whole options
      // object rather than merging it, and typescript-eslint backfills any omitted flag
      // from its permissive defaults — so a narrow { allowNumber: true } would silently
      // re-permit any/boolean/nullish/regexp. Every flag is restated deliberately.
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        {
          allowAny: false,
          allowBoolean: false,
          allowNever: false,
          allowNullish: false,
          allowNumber: true,
          allowRegExp: false,
        },
      ],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/prefer-nullish-coalescing": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "prefer-const": "error",
    },
  },
  {
    // `unsafeMakeSpaceScope` is the one place a wider scope could be minted.
    // Confine it to the resolver; every other module receives a scope, never builds one.
    // Tests are exempt: they must construct scopes to exercise the stores at all.
    files: ["src/**/*.ts"],
    ignores: ["src/services/space-resolver.ts", "src/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          // `patterns`, not `paths`: paths match a literal specifier, and with
          // co-located tests the same module is reached as "./space-scope.js"
          // from src/schema and "../schema/space-scope.js" from elsewhere.
          patterns: [
            {
              group: ["**/space-scope.js"],
              importNames: ["unsafeMakeSpaceScope"],
              message: "Only space-resolver may construct a SpaceScope.",
            },
          ],
        },
      ],
    },
  },
  // Root config files live outside the tsconfig project, so type-aware rules error on them.
  {
    files: ["*.js", "*.ts"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { parser: tseslint.parser },
  },
  prettier,
  { ignores: ["dist/", "node_modules/", "coverage/"] },
);
