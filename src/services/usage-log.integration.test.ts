import { SqlClient } from "@effect/sql";
import { Effect, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { SpaceId } from "../schema/ids.js";
import { unsafeMakeSpaceScope } from "../schema/space-scope.js";
import { recordUsage, withUsage } from "./usage-log.js";
import { runDb } from "../test-helpers/db.js";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

const personal = unsafeMakeSpaceScope(Schema.decodeUnknownSync(SpaceId)("personal"), []);

const seedSpaces = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO space (id, label) VALUES ('personal','Personal')`;
});

describe("recordUsage", () => {
  it("stores counts and never content", async () => {
    const row = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* recordUsage(personal, {
          tool: "recall_facts",
          resultCount: 7,
          durationMs: 12,
          capTripped: false,
        });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ tool: string; result_count: number; cap_tripped: boolean }>`
          SELECT tool, result_count, cap_tripped FROM usage_event
        `;
        return rows[0];
      }),
    );
    expect(row?.tool).toBe("recall_facts");
    expect(row?.result_count).toBe(7);
    expect(row?.cap_tripped).toBe(false);
  });

  it("has NO column able to hold query text or result ids", async () => {
    // Structural guarantee: a read log cannot become a shadow copy of what you
    // asked or what you were shown. Asserting the column SET, not a value.
    const columns = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ column_name: string }>`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'usage_event' ORDER BY column_name
        `;
        return rows.map((r) => r.column_name);
      }),
    );
    expect(columns).toEqual([
      "cap_tripped",
      "duration_ms",
      "id",
      "occurred_at",
      "result_count",
      "space_id",
      "tool",
    ]);
  });

  it("records a cap trip so the Stage 3 trigger is a query, not a recollection", async () => {
    const tripped = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* recordUsage(personal, {
          tool: "recall_facts",
          resultCount: 200,
          durationMs: 40,
          capTripped: true,
        });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`
          SELECT count(*) AS n FROM usage_event WHERE cap_tripped
        `;
        return Number(rows[0]?.n ?? 0);
      }),
    );
    expect(tripped).toBe(1);
  });
});

describe("withUsage", () => {
  it("times the wrapped read and logs its result count", async () => {
    const row = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const value = yield* withUsage(personal, "search_notes", Effect.succeed(["a", "b"]), {
          count: (v) => v.length,
          capTripped: () => false,
        });
        expect(value).toEqual(["a", "b"]);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ result_count: number; duration_ms: number }>`
          SELECT result_count, duration_ms FROM usage_event
        `;
        return rows[0];
      }),
    );
    expect(row?.result_count).toBe(2);
    expect(row?.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("does not log when the wrapped read fails", async () => {
    const count = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* withUsage(personal, "search_notes", Effect.fail("boom" as const), {
          count: () => 0,
          capTripped: () => false,
        }).pipe(Effect.catchAll(() => Effect.void));
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM usage_event`;
        return Number(rows[0]?.n ?? -1);
      }),
    );
    // A failed read produced no results, so counting it would inflate the
    // Stage 0 checkpoint with reads that never returned anything.
    expect(count).toBe(0);
  });
});
