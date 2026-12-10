import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { defineConfig } from "vitest/config";

// `.env` is a local-developer convenience; CI supplies the same variables
// directly in the job environment. Guarded by existsSync rather than a try/catch
// because `loadEnvFile` THROWS ENOENT when the file is absent — unguarded, that
// aborts config load before a single test runs, so the suite would be red on any
// checkout without a `.env` (every CI run, and every fresh clone).
if (existsSync(".env")) {
  loadEnvFile(".env");
}

export default defineConfig({
  test: {
    // Also matches *.integration.test.ts — no second pattern needed.
    include: ["src/**/*.test.ts"],
    // Real Postgres, one shared database, so suites must not interleave truncations.
    fileParallelism: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts"],
      exclude: [
        // Tests are co-located under src/, so they must be excluded explicitly
        // or they inflate their own coverage.
        "src/**/*.test.ts",
        "src/test-helpers/**",
        // Thin declaration-only modules: Config/Layer wiring with no branches
        // worth counting. `src/config/spaces.ts` is deliberately NOT excluded —
        // it is a pure parser with seven distinct failure branches and its own
        // in-process unit tests, so excluding it hid exactly the code coverage
        // should be watching.
        "src/config/env.ts",
        "src/layers/**",
        // Composition roots: the Layer graph plus NodeRuntime.runMain. Only
        // reachable by starting a real process.
        "src/main.ts",
        // The stdio transport and its capability probe are exercised by spawning
        // the real binary as a subprocess (mcp/server.integration.test.ts, same
        // category as main.ts above) — run, but structurally invisible to
        // V8/istanbul coverage in the parent process; the probe's pure helpers
        // are unit-tested in mcp/client-capabilities.test.ts. `makeServer`
        // itself lives in mcp/server.ts precisely so it is NOT hidden by this
        // line: it is covered in-process (mcp/make-server.integration.test.ts).
        "src/mcp/stdio.ts",
        // The HTTP composition root: Config reads and runMain. Excluded ahead of
        // Task 8 (PR C), which creates it, so that PR needs no config edit; its
        // handler and Node wrapper get in-process tests there (src/http/*.test.ts).
        "src/http/main.ts",
        // The @effect/cli command tree plus runMain. createSpace/forgetSpace, the
        // branching logic in this file, are exported and covered in-process by
        // cli/spaces.integration.test.ts; the token commands' logic lives in
        // cli/token.ts (createTokenAndPrint, plus renderTokenList and renderRevoke),
        // covered in-process by cli/token.test.ts and cli/token.integration.test.ts.
        "src/cli/main.ts",
      ],
      thresholds: { lines: 90, functions: 90, branches: 90, statements: 90 },
    },
  },
});
