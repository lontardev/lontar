import { SqlClient } from "@effect/sql";
import { Effect } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { createSpace, forgetSpace } from "./spaces.js";
import { runDb } from "../test-helpers/db.js";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

describe("createSpace", () => {
  it("inserts a space", async () => {
    const ids = await runDb(
      Effect.gen(function* () {
        yield* createSpace("personal", "Personal");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ id: string }>`SELECT id FROM space`;
        return rows.map((r) => r.id);
      }),
    );
    expect(ids).toEqual(["personal"]);
  });

  it("rejects an id the database CHECK would reject", async () => {
    const outcome = await runDb(
      createSpace("Personal", "Bad").pipe(
        Effect.as("accepted"),
        Effect.catchAll(() => Effect.succeed("rejected")),
      ),
    );
    expect(outcome).toBe("rejected");
  });

  it("is idempotent — re-creating an existing space succeeds without duplicating", async () => {
    const count = await runDb(
      Effect.gen(function* () {
        yield* createSpace("personal", "Personal");
        yield* createSpace("personal", "Personal Renamed");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM space`;
        return Number(rows[0]?.n ?? -1);
      }),
    );
    expect(count).toBe(1);
  });
});

describe("forgetSpace", () => {
  it("drops an empty space and its telemetry", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* createSpace("scratch", "Scratch");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO usage_event (space_id, tool, result_count, duration_ms)
          VALUES ('scratch', 'recall_facts', 0, 1)
        `;
        yield* forgetSpace("scratch");
        const spaces = yield* sql<{ n: string }>`SELECT count(*) AS n FROM space`;
        const events = yield* sql<{ n: string }>`SELECT count(*) AS n FROM usage_event`;
        return { spaces: Number(spaces[0]?.n ?? -1), events: Number(events[0]?.n ?? -1) };
      }),
    );
    // Telemetry cascades; that is deliberate, it is derived and disposable.
    expect(result).toEqual({ spaces: 0, events: 0 });
  });

  it("REFUSES to drop a space that still holds facts", async () => {
    const state = await runDb(
      Effect.gen(function* () {
        yield* createSpace("personal", "Personal");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, source)
          VALUES ('personal', 'still here', now(), 'test')
        `;
        const outcome = yield* forgetSpace("personal").pipe(
          Effect.as("dropped"),
          Effect.catchAll(() => Effect.succeed("refused")),
        );
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM space`;
        return { outcome, spaces: Number(rows[0]?.n ?? -1) };
      }),
    );
    // Removing a space must never silently destroy content.
    expect(state).toEqual({ outcome: "refused", spaces: 1 });
  });

  it("REFUSES to drop a space that still holds notes", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* createSpace("personal", "Personal");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO note (space_id, title, body, occurred_at, source)
          VALUES ('personal', 't', 'b', now(), 'test')
        `;
        return yield* forgetSpace("personal").pipe(
          Effect.as("dropped"),
          Effect.catchAll(() => Effect.succeed("refused")),
        );
      }),
    );
    expect(outcome).toBe("refused");
  });

  it("CONTRACT: refuses an unknown space instead of reporting it dropped", async () => {
    // A misspelled id deletes nothing, so it must fail: success would print
    // "Dropped space" for a space that never existed.
    const outcome = await runDb(
      forgetSpace("ghost").pipe(
        Effect.as("dropped"),
        Effect.catchAll((error) => Effect.succeed("_tag" in error ? error._tag : "untagged")),
      ),
    );
    expect(outcome).toBe("SpaceNotFound");
  });
});
