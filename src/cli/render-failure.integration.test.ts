import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { SqlClient } from "@effect/sql";
import { PgMigrator } from "@effect/sql-pg";
import { SqlError } from "@effect/sql/SqlError";
import { Cause, Effect, Exit } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { renderFailure } from "./render-failure.js";
import { runDb } from "../test-helpers/db.js";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

/** Stands in for a value of the user's, which Postgres quotes in the error it raises. */
const PRIVATE = "private-value-in-a-row";

/**
 * Runs one failing migration through the real migrator, numbered after every
 * real one. The failure rolls the migrator's transaction back, so
 * `effect_sql_migrations` never keeps its row.
 */
const failMigration = async (
  migration: Effect.Effect<void, unknown, SqlClient.SqlClient>,
): Promise<Cause.Cause<unknown>> => {
  const exit = await runDb(
    Effect.exit(
      PgMigrator.make({})({ loader: PgMigrator.fromRecord({ "9999_probe": migration }) }),
    ),
  );
  if (Exit.isSuccess(exit)) {
    throw new Error("expected the migration to fail");
  }
  return exit.cause;
};

describe("renderFailure", () => {
  it("CONTRACT: a failed migration shows the SQLSTATE and constraint, never a value", async () => {
    const cause = await failMigration(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`
          INSERT INTO access_token (name, token_hash, token_prefix, scope)
          VALUES ('probe', ${"f".repeat(64)}, 'lontar_pat_AAAA', ${PRIVATE})
        `,
      ).pipe(Effect.asVoid),
    );
    const out = renderFailure(cause);
    expect(out).toContain('Migration "9999_probe" failed');
    expect(out.split("\n").at(-1)).toBe(
      "Postgres error: SQLSTATE 23514, constraint access_token_scope_check",
    );
    expect(out).not.toContain(PRIVATE);
    // The control: Postgres did quote the value, so its absence is not luck.
    expect(inspect([...Cause.defects(cause)], { depth: null })).toContain(PRIVATE);
  });

  it("shows the SQLSTATE alone when no constraint was violated", async () => {
    const cause = await failMigration(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT ${PRIVATE}::uuid`).pipe(
        Effect.asVoid,
      ),
    );
    const out = renderFailure(cause);
    expect(out.split("\n").at(-1)).toBe("Postgres error: SQLSTATE 22P02");
    expect(out).not.toContain(PRIVATE);
  });

  it("adds nothing for a migration that failed outside Postgres", async () => {
    const cause = await failMigration(Effect.fail("not SQL"));
    expect(renderFailure(cause)).toBe(Cause.pretty(cause));
  });

  it.each([
    ["a SqlError with no SQLSTATE", new SqlError({ cause: { code: "ECONNREFUSED" } })],
    ["an error that is not a SqlError", { cause: { code: "23505" } }],
  ])("adds nothing for %s", (_label, error) => {
    const cause = Cause.fail(error);
    expect(renderFailure(cause)).toBe(Cause.pretty(cause));
  });
});

describe("the CLI entry point", () => {
  it("CONTRACT: prints the SQLSTATE of a failed command to stderr, and nothing to stdout", () => {
    // A database that does not exist: a Postgres failure that writes nowhere.
    const url = new URL(process.env["LONTAR_TEST_DATABASE_URL"] ?? "");
    url.pathname = "/lontar_no_such_database";
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url)),
        fileURLToPath(new URL("./main.ts", import.meta.url)),
        "migrate",
      ],
      { encoding: "utf8", env: { ...process.env, LONTAR_DATABASE_URL: url.href }, timeout: 30_000 },
    );
    // A child killed at the timeout passes every check below.
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Postgres error: SQLSTATE 3D000\n");
  }, 60_000);
});
