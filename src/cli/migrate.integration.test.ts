import { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Effect } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { runDb } from "../test-helpers/db.js";
import { sqlErrorDetail } from "../utils/sql-error-detail.js";
import tokenScopeMigration from "../../migrations/0003_token_scope.js";
import noteSearchMigration from "../../migrations/0005_note_search_splits_paths.js";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

const columnIsNullable = (table: string, column: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ is_nullable: string; column_default: string | null }>`
      SELECT is_nullable, column_default FROM information_schema.columns
      WHERE table_name = ${table} AND column_name = ${column}
    `;
    return rows[0];
  });

describe("0001_initial", () => {
  it("creates all four tables", async () => {
    const names = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ table_name: string }>`
          SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name IN ('space','fact','note','usage_event')
          ORDER BY table_name
        `;
        return rows.map((r) => r.table_name);
      }),
    );
    expect(names).toEqual(["fact", "note", "space", "usage_event"]);
  });

  it("leaves fact.valid_from NOT NULL and WITHOUT a default", async () => {
    // The uni-temporal-degradation guard. A DEFAULT now() here would let an
    // omitted valid_from be resolved silently by the database.
    const col = await runDb(columnIsNullable("fact", "valid_from"));
    expect(col?.is_nullable).toBe("NO");
    expect(col?.column_default).toBeNull();
  });

  it("maintains note.search as a generated tsvector", async () => {
    const rank = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal')`;
        yield* sql`
          INSERT INTO note (space_id, title, body, occurred_at, source)
          VALUES ('personal', 'Postgres choice', 'We picked Postgres over SQLite for lontar.',
                  now(), 'test')
        `;
        const rows = yield* sql<{ n: string }>`
          SELECT count(*) AS n FROM note WHERE search @@ plainto_tsquery('english', 'sqlite')
        `;
        return Number(rows[0]?.n ?? 0);
      }),
    );
    expect(rank).toBe(1);
  });

  it("refuses a fact superseding a fact in another space", async () => {
    const failed = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal'), ('work', 'Work')`;
        const inserted = yield* sql<{ id: string }>`
          INSERT INTO fact (space_id, statement, valid_from, source)
          VALUES ('personal', 'lives in Jakarta', now(), 'test')
          RETURNING id
        `;
        const target = inserted[0]?.id ?? "";
        return yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, source, supersedes)
          VALUES ('work', 'lives in Bandung', now(), 'test', ${target})
        `.pipe(
          Effect.as("accepted"),
          Effect.catchAll(() => Effect.succeed("rejected")),
        );
      }),
    );
    expect(failed).toBe("rejected");
  });

  it("refuses a fact superseding itself", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal')`;
        return yield* sql`
          INSERT INTO fact (id, space_id, statement, valid_from, source, supersedes)
          VALUES ('11111111-1111-4111-8111-111111111111', 'personal', 'x', now(), 'test',
                  '11111111-1111-4111-8111-111111111111')
        `.pipe(
          Effect.as("accepted"),
          Effect.catchAll(() => Effect.succeed("rejected")),
        );
      }),
    );
    expect(outcome).toBe("rejected");
  });

  it("cascades usage_event on space delete but refuses to orphan a fact", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal')`;
        yield* sql`
          INSERT INTO usage_event (space_id, tool, result_count, duration_ms)
          VALUES ('personal', 'recall_facts', 3, 12)
        `;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, source)
          VALUES ('personal', 'has a fact', now(), 'test')
        `;
        return yield* sql`DELETE FROM space WHERE id = 'personal'`.pipe(
          Effect.as("accepted"),
          Effect.catchAll(() => Effect.succeed("rejected")),
        );
      }),
    );
    // Telemetry is disposable; memories are not. The fact's FK blocks the delete.
    expect(result).toBe("rejected");
  });
});

describe("0002_access_tokens", () => {
  it("is recorded by the migrator, so its file name was not silently skipped", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ migration_id: number; name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
      }),
    );
    expect(rows.map((r) => `${r.migration_id}|${r.name}`)).toEqual([
      "1|initial",
      "2|access_tokens",
      "3|token_scope",
      "4|fact_retired_by",
      "5|note_search_splits_paths",
    ]);
  });
});

describe("0003_token_scope", () => {
  it("CONTRACT: backfills a token created before it to full", async () => {
    const scope = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Replays 0003 against a row in 0002's shape. The replay always fails,
        // so the transaction rolls back and the shared column is never lost.
        const replay = Effect.gen(function* () {
          yield* sql`ALTER TABLE access_token DROP COLUMN scope`;
          yield* sql`
            INSERT INTO access_token (name, token_hash, token_prefix)
            VALUES ('before-0003', ${"b".repeat(64)}, 'lontar_pat_AAAA')
          `;
          yield* tokenScopeMigration;
          const rows = yield* sql<{ scope: string }>`
            SELECT scope FROM access_token WHERE name = 'before-0003'
          `;
          return yield* Effect.fail(rows[0]?.scope ?? "no row");
        });
        return yield* sql.withTransaction(replay).pipe(Effect.flip);
      }),
    );
    expect(scope).toBe("full");
  });

  it("CONTRACT: leaves access_token.scope NOT NULL and WITHOUT a default", async () => {
    // A default here would hand every insert that forgets the scope a level.
    const col = await runDb(columnIsNullable("access_token", "scope"));
    expect(col?.is_nullable).toBe("NO");
    expect(col?.column_default).toBeNull();
  });

  it("CONTRACT: refuses a token row with no scope or an unknown one", async () => {
    const results = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const attempt = (insert: Effect.Effect<unknown, SqlError>) =>
          insert.pipe(
            Effect.as("accepted"),
            Effect.catchTag("SqlError", (error) =>
              Effect.succeed(sqlErrorDetail(error).sqlstate ?? "error"),
            ),
          );
        return {
          missing: yield* attempt(sql`
            INSERT INTO access_token (name, token_hash, token_prefix)
            VALUES ('missing', ${"c".repeat(64)}, 'lontar_pat_AAAA')`),
          admin: yield* attempt(sql`
            INSERT INTO access_token (name, token_hash, token_prefix, scope)
            VALUES ('admin', ${"d".repeat(64)}, 'lontar_pat_AAAA', 'admin')`),
          control: yield* attempt(sql`
            INSERT INTO access_token (name, token_hash, token_prefix, scope)
            VALUES ('control', ${"e".repeat(64)}, 'lontar_pat_AAAA', 'write')`),
        };
      }),
    );
    expect(results).toEqual({ missing: "23502", admin: "23514", control: "accepted" });
  });
});

describe("0004_fact_retired_by", () => {
  it("adds ended_by and corrected_by as nullable columns with no default", async () => {
    const cols = await runDb(
      Effect.all([columnIsNullable("fact", "ended_by"), columnIsNullable("fact", "corrected_by")]),
    );
    for (const col of cols) {
      expect(col?.is_nullable).toBe("YES");
      expect(col?.column_default).toBeNull();
    }
  });
});

describe("0005_note_search_splits_paths", () => {
  it("CONTRACT: re-indexes a note stored before it", async () => {
    const hits = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal')`;
        // Replays 0005 over a row in 0001's shape. The replay always fails, so
        // the transaction rolls back and the shared column is never lost.
        const replay = Effect.gen(function* () {
          yield* sql`ALTER TABLE note DROP COLUMN search`;
          yield* sql`
            ALTER TABLE note ADD COLUMN search tsvector GENERATED ALWAYS AS
              (to_tsvector('english', title || ' ' || body)) STORED
          `;
          yield* sql`
            INSERT INTO note (space_id, title, body, occurred_at, source)
            VALUES ('personal', 'Old note', 'See src/services/note-store.ts here.', now(), 'test')
          `;
          const count = sql<{ n: string }>`
            SELECT count(*) AS n FROM note
            WHERE search @@ plainto_tsquery('english', 'note-store')
          `;
          const before = (yield* count)[0]?.n;
          yield* noteSearchMigration;
          const after = (yield* count)[0]?.n;
          return yield* Effect.fail({ before, after });
        });
        return yield* sql.withTransaction(replay).pipe(Effect.flip);
      }),
    );
    expect(hits).toEqual({ before: "0", after: "1" });
  });

  it("CONTRACT: keeps the GIN index, which dropping the column also drops", async () => {
    const defs = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ indexdef: string }>`
          SELECT indexdef FROM pg_indexes
          WHERE tablename = 'note' AND indexname = 'note_search_idx'
        `;
        return rows.map((r) => r.indexdef);
      }),
    );
    expect(defs).toHaveLength(1);
    expect(defs[0]).toContain("USING gin (search)");
  });
});
