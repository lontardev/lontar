import { NodeContext } from "@effect/platform-node";
import { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Either, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { exportSpace } from "./export.js";
import { runMigrations } from "./migrate.js";
import { SpaceId } from "../schema/ids.js";
import { runDb } from "../test-helpers/db.js";

const alpha = Schema.decodeUnknownSync(SpaceId)("alpha");

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

const runExport = (seed: Effect.Effect<void, SqlError, SqlClient.SqlClient>) => {
  const out = mkdtempSync(join(tmpdir(), "lontar-export-"));
  return runDb(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO space (id, label) VALUES ('alpha', 'Alpha'), ('beta', 'Beta')`;
      yield* seed;
      return yield* exportSpace(alpha, out);
    }).pipe(Effect.provide(NodeContext.layer), Effect.orDie),
  ).then((summary) => ({ ...summary, out }));
};

describe("exportSpace", () => {
  it("round-trips BOTH temporal axes, including a corrected fact's inherited valid_from", async () => {
    const summary = await runExport(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // An original, then its `corrected` successor. The successor INHERITS
        // valid_from, which is exactly the value a uni-temporal export would lose.
        const rows = yield* sql<{ id: string }>`
          INSERT INTO fact (space_id, statement, subject, valid_from, source)
          VALUES ('alpha', 'was never true', 'proj-a', '2020-01-01T00:00:00Z', 'test')
          RETURNING id
        `;
        const originalId = rows[0]?.id ?? "";
        yield* sql`UPDATE fact SET invalidated_at = now() WHERE id = ${originalId}`;
        yield* sql`
          INSERT INTO fact (space_id, statement, subject, valid_from, source, supersedes)
          VALUES ('alpha', 'the truth', 'proj-a', '2020-01-01T00:00:00Z', 'test', ${originalId})
        `;
      }),
    );

    const index = readFileSync(join(summary.out, "alpha", "facts.md"), "utf8");
    expect(summary.facts).toBe(2);
    // The invalidated original survives the export — the belief axis is preserved.
    expect(index).toContain('statement: "was never true"');
    // Both rows carry the SAME valid_from: the successor inherited it.
    const validFroms = [...index.matchAll(/^valid_from: "(.+)"$/gm)].map((m) => m[1]);
    expect(validFroms).toEqual(["2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z"]);
    // Exactly one row is invalidated, and it is not the successor.
    expect(
      [...index.matchAll(/^invalidated_at: (.+)$/gm)].filter((m) => m[1] !== "null"),
    ).toHaveLength(1);
  });

  it("CONTRACT: facts.md is a clean multi-document YAML stream, no empty doc between facts", async () => {
    // Two adjacent "---" lines parse as an empty `null` document sitting between
    // the two real ones -- exactly what a trailing "---" on every block would
    // produce. This asserts the property directly rather than trusting that
    // factBlock's shape is right by inspection.
    const summary = await runExport(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, source)
          VALUES ('alpha', 'fact one', now(), 'test'),
                 ('alpha', 'fact two', now(), 'test')
        `;
      }),
    );
    const index = readFileSync(join(summary.out, "alpha", "facts.md"), "utf8");
    expect(summary.facts).toBe(2);
    const markers = index.split("\n").filter((line) => line === "---");
    // One leading marker per fact -- never a pair with nothing real between them.
    expect(markers).toHaveLength(2);
  });

  it("escapes a statement that would break bare YAML", async () => {
    const summary = await runExport(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, source)
          VALUES ('alpha', ${'key: "value" — and a\nnewline'}, now(), 'test')
        `;
      }),
    );
    const index = readFileSync(join(summary.out, "alpha", "facts.md"), "utf8");
    expect(index).toContain('statement: "key: \\"value\\" — and a\\nnewline"');
  });

  it("writes one file per note and exports only the requested space", async () => {
    const summary = await runExport(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO note (space_id, title, body, occurred_at, source)
          VALUES ('alpha', 'Note A', '# body a', now(), 'test'),
                 ('beta',  'Note B', '# body b', now(), 'test')
        `;
      }),
    );
    const files = readdirSync(join(summary.out, "alpha", "notes"));
    expect(summary.notes).toBe(1);
    expect(files).toHaveLength(1);
    const doc = readFileSync(join(summary.out, "alpha", "notes", files[0] ?? ""), "utf8");
    expect(doc).toContain('title: "Note A"');
    expect(doc).toContain("# body a");
    expect(doc).not.toContain("body b");
  });

  it("prunes a note file whose note was deleted since the last export", async () => {
    const out = mkdtempSync(join(tmpdir(), "lontar-export-"));
    await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO space (id, label) VALUES ('alpha', 'Alpha')`;
        const rows = yield* sql<{ id: string }>`
          INSERT INTO note (space_id, title, body, occurred_at, source)
          VALUES ('alpha', 'Will be deleted', '# gone soon', now(), 'test')
          RETURNING id
        `;
        yield* exportSpace(alpha, out);
        // The first export wrote exactly one note file. Deleting the note from
        // the database, then exporting again, must remove that stale file --
        // otherwise a restore from this directory resurrects a note the user
        // explicitly deleted.
        const before = readdirSync(join(out, "alpha", "notes"));
        expect(before).toHaveLength(1);
        yield* sql`DELETE FROM note WHERE id = ${rows[0]?.id ?? ""}`;
        yield* exportSpace(alpha, out);
      }).pipe(Effect.provide(NodeContext.layer), Effect.orDie),
    );
    expect(readdirSync(join(out, "alpha", "notes"))).toHaveLength(0);
  });

  it("writes each fact's retiring actors beside its source", async () => {
    const summary = await runExport(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, valid_to, ended_by, source)
          VALUES ('alpha', 'ended by hermes', '2020-01-01T00:00:00Z', '2021-01-01T00:00:00Z',
                  'hermes', 'claude-code')
        `;
      }),
    );
    const index = readFileSync(join(summary.out, "alpha", "facts.md"), "utf8");
    expect(index).toContain('source: "claude-code"');
    expect(index).toContain('ended_by: "hermes"');
    expect(index).toContain("corrected_by: null");
  });

  it("CONTRACT: export writes each fact's and note's source_ref", async () => {
    // The recall and search renders leave source_ref out, so export is the one
    // place a fact's tool-use id can be read to trace it to its session.
    const summary = await runExport(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, source, source_ref)
          VALUES ('alpha', 'has a ref', now(), 'claude-code', 'toolu_01A9xQ7bKcLmN3pR5sT8vW2y')
        `;
        yield* sql`
          INSERT INTO note (space_id, title, body, occurred_at, source, source_ref)
          VALUES ('alpha', 'Note R', '# body r', now(), 'claude-code', 'toolu_01A9xQ7bKcLmN3pR5sT8vW2y')
        `;
      }),
    );
    const index = readFileSync(join(summary.out, "alpha", "facts.md"), "utf8");
    expect(index).toContain('source_ref: "toolu_01A9xQ7bKcLmN3pR5sT8vW2y"');
    const files = readdirSync(join(summary.out, "alpha", "notes"));
    expect(files).toHaveLength(1);
    const doc = readFileSync(join(summary.out, "alpha", "notes", files[0] ?? ""), "utf8");
    expect(doc).toContain('source_ref: "toolu_01A9xQ7bKcLmN3pR5sT8vW2y"');
  });

  it("exports an existing space that holds nothing", async () => {
    const summary = await runExport(Effect.void);
    expect(summary.facts).toBe(0);
    expect(summary.notes).toBe(0);
    expect(readFileSync(join(summary.out, "alpha", "facts.md"), "utf8")).toContain("0 fact(s)");
  });

  it("CONTRACT: an unknown space is refused before anything is written", async () => {
    // A misspelled --space must not produce an empty export that reads as a
    // successful backup: export is the durability tool.
    const out = mkdtempSync(join(tmpdir(), "lontar-export-"));
    const ghost = Schema.decodeUnknownSync(SpaceId)("ghost");
    const outcome = await runDb(
      exportSpace(ghost, out).pipe(Effect.either, Effect.provide(NodeContext.layer), Effect.orDie),
    );
    expect(Either.isLeft(outcome) ? outcome.left._tag : "exported").toBe("SpaceNotFound");
    expect(existsSync(join(out, "ghost"))).toBe(false);
  });
});
