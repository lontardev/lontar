import { SqlClient } from "@effect/sql";
import { PgClient } from "@effect/sql-pg";
import {
  Cause,
  ConfigProvider,
  Duration,
  Effect,
  Exit,
  ManagedRuntime,
  Option,
  Redacted,
} from "effect";
import { describe, expect, it } from "vitest";
import { TestDatabaseUrl } from "../config/env.js";
import { HEALTH_PROBE_TIMEOUT } from "../http/handler.js";
import { waitUntilActive } from "../test-helpers/db.js";
import { DatabaseLive, DB_CONNECT_TIMEOUT, databaseLayer, TestDatabaseLive } from "./database.js";

describe("database layer", () => {
  it("connects to lontar_test and reports PostgreSQL 16 or newer", async () => {
    const program = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ major: number }>`
        SELECT current_setting('server_version_num')::int / 10000 AS major
      `;
      return rows[0]?.major ?? 0;
    });

    const major = await Effect.runPromise(Effect.provide(program, TestDatabaseLive));
    expect(major).toBeGreaterThanOrEqual(16);
  });

  it("resolves gen_random_uuid() without the pgcrypto extension", async () => {
    const program = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ id: string }>`SELECT gen_random_uuid() AS id`;
      return rows[0]?.id ?? "";
    });

    const id = await Effect.runPromise(Effect.provide(program, TestDatabaseLive));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

/**
 * Deviation E29 of the personal-central-memory plan. The threat model lives
 * with DB_CONNECT_TIMEOUT in database.ts; these tests pin that both shipped
 * layers carry the cap, and prove it bounds the wait.
 */
describe("databaseLayer", () => {
  it("CONTRACT: both shipped layers carry the cap", async () => {
    // Each export is built the way the process that uses it builds it:
    // DatabaseLive reads LONTAR_DATABASE_URL, pointed here at the suite
    // database, so the pin fails if either export stops going through the
    // factory's default. Building a layer does connect — @effect/sql-pg's
    // make() runs its own connectivity probe — but only the cap is asserted.
    const capOf = (layer: typeof DatabaseLive) =>
      Effect.provide(
        Effect.map(PgClient.PgClient, (client) => client.config.connectTimeout),
        layer,
      );
    const caps = await Effect.runPromise(
      Effect.gen(function* () {
        const suiteUrl = Redacted.value(yield* TestDatabaseUrl);
        const live = yield* Effect.withConfigProvider(
          capOf(DatabaseLive),
          ConfigProvider.fromMap(new Map([["LONTAR_DATABASE_URL", suiteUrl]])),
        );
        const test = yield* capOf(TestDatabaseLive);
        return [live, test];
      }),
    );
    expect(caps).toEqual([DB_CONNECT_TIMEOUT, DB_CONNECT_TIMEOUT]);
  });

  it("fails a checkout that waits past the cap instead of waiting forever", async () => {
    const busy = ManagedRuntime.make(
      databaseLayer(TestDatabaseUrl, { connectTimeout: "250 millis", maxConnections: 1 }),
    );
    try {
      // The pool's one connection, held for four seconds: the probe below can
      // only answer by timing out, never by waiting the hold out. The text
      // stays raw SQL here — interpolating it would bind it as a parameter and
      // return instantly — while waitUntilActive binds its prefix as a string.
      const sleeping = busy
        .runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT pg_sleep(4)`))
        .catch(() => undefined);
      await waitUntilActive("SELECT pg_sleep(4)");
      const started = Date.now();
      const exit = await busy.runPromiseExit(
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT 1`),
      );
      // pg-pool's checkout timeout surfaces as the driver's SqlError, not as a
      // defect or an interruption.
      expect(Exit.isFailure(exit) && Cause.failureOption(exit.cause)).toEqual(
        Option.some(expect.objectContaining({ _tag: "SqlError" })),
      );
      // The cap is 250 millis and the hold four seconds: an answer this early
      // can only be the cap firing.
      expect(Date.now() - started).toBeLessThan(2_000);
      await sleeping;
    } finally {
      await busy.dispose();
    }
  }, 10_000);

  it("CONTRACT: the health probe's budget stays under the pool cap", () => {
    // Deviation E29's design depends on this ordering; the consequence it buys is
    // spelled out once at HEALTH_PROBE_TIMEOUT. The two values live in
    // different modules, so this line is the pin (the fact-store/temporal
    // cross-file-invariant precedent).
    expect(Duration.toMillis(HEALTH_PROBE_TIMEOUT)).toBeLessThan(
      Duration.toMillis(DB_CONNECT_TIMEOUT),
    );
  });
});
