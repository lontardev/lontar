import { SqlClient } from "@effect/sql";
import { DateTime, Effect, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { NoteId, SpaceId } from "../schema/ids.js";
import { unsafeMakeSpaceScope } from "../schema/space-scope.js";
import { forgetNote, rememberNote, searchNotes } from "./note-store.js";
import { runDb } from "../test-helpers/db.js";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

const sid = (s: string): SpaceId => Schema.decodeUnknownSync(SpaceId)(s);
const personal = unsafeMakeSpaceScope(sid("personal"), []);
const work = unsafeMakeSpaceScope(sid("work"), [sid("personal")]);

const seedSpaces = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO space (id, label) VALUES ('personal','Personal'), ('work','Work')`;
});

describe("rememberNote", () => {
  it("defaults occurred_at to now when omitted", async () => {
    const row = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, { title: "Standup", body: "Discussed lontar.", source: "t" });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ occurred_at: Date; recorded_at: Date }>`
          SELECT occurred_at, recorded_at FROM note
        `;
        return rows[0];
      }),
    );
    expect(
      Math.abs((row?.occurred_at.getTime() ?? 0) - (row?.recorded_at.getTime() ?? 0)),
    ).toBeLessThan(5_000);
  });

  it("accepts a backdated occurred_at", async () => {
    const year = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Old decision",
          body: "We chose Postgres.",
          occurredAt: DateTime.unsafeMake("2024-05-05T00:00:00Z"),
          source: "t",
        });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ occurred_at: Date }>`SELECT occurred_at FROM note`;
        return rows[0]?.occurred_at.getUTCFullYear();
      }),
    );
    expect(year).toBe(2024);
  });

  it("rejects a title longer than 200 characters", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* rememberNote(personal, {
          title: "t".repeat(201),
          body: "b",
          source: "t",
        }).pipe(
          Effect.as("accepted"),
          Effect.catchAll(() => Effect.succeed("rejected")),
        );
      }),
    );
    expect(outcome).toBe("rejected");
  });
});

describe("searchNotes", () => {
  const seedNotes = Effect.gen(function* () {
    yield* seedSpaces;
    yield* rememberNote(work, {
      title: "Client ACME kickoff",
      body: "ACME wants the migration finished by March.",
      source: "t",
    });
    yield* rememberNote(personal, {
      title: "Datastore decision",
      body: "Chose Postgres over SQLite because bi-temporal comparison needs timestamptz.",
      source: "t",
    });
    yield* rememberNote(personal, {
      title: "Unrelated",
      body: "Bought coffee beans.",
      source: "t",
    });
  });

  it("matches on the generated tsvector across title and body", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedNotes;
        const { rows } = yield* searchNotes(personal, { query: "postgres" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Datastore decision"]);
  });

  it("never returns a note from a space outside the read list", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedNotes;
        // The fixture HAS a matching work note; a broken filter would return it.
        const { rows } = yield* searchNotes(personal, { query: "acme" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual([]);
  });

  it("lets a work scope reach personal notes, asymmetrically", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedNotes;
        const { rows } = yield* searchNotes(work, { query: "postgres" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Datastore decision"]);
  });

  it("filters by occurred_at when as_of is supplied", async () => {
    const counts = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Retro",
          body: "Postgres has been solid.",
          occurredAt: DateTime.unsafeMake("2026-01-01T00:00:00Z"),
          source: "t",
        });
        const before = yield* searchNotes(personal, {
          query: "postgres",
          asOf: DateTime.unsafeMake("2025-06-01T00:00:00Z"),
        });
        const after = yield* searchNotes(personal, {
          query: "postgres",
          asOf: DateTime.unsafeMake("2026-06-01T00:00:00Z"),
        });
        return { before: before.rows.length, after: after.rows.length };
      }),
    );
    expect(counts).toEqual({ before: 0, after: 1 });
  });

  it("hides a superseded note unless as_of is supplied", async () => {
    const counts = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const first = yield* rememberNote(personal, {
          title: "Draft",
          body: "Postgres maybe.",
          occurredAt: DateTime.unsafeMake("2026-01-01T00:00:00Z"),
          source: "t",
        });
        const sql = yield* SqlClient.SqlClient;
        const second = yield* rememberNote(personal, {
          title: "Final",
          body: "Postgres definitely.",
          occurredAt: DateTime.unsafeMake("2026-02-01T00:00:00Z"),
          source: "t",
        });
        yield* sql`UPDATE note SET superseded_by = ${second} WHERE id = ${first}`;

        const current = yield* searchNotes(personal, { query: "postgres" });
        const historical = yield* searchNotes(personal, {
          query: "postgres",
          asOf: DateTime.unsafeMake("2026-03-01T00:00:00Z"),
        });
        return { current: current.rows.length, historical: historical.rows.length };
      }),
    );
    expect(counts).toEqual({ current: 1, historical: 2 });
  });

  it("honors an explicit limit and reports every match", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO note (space_id, title, body, occurred_at, source)
          SELECT 'personal', 'Note ' || g, 'postgres is mentioned here', now(), 'test'
          FROM generate_series(1, 30) AS g
        `;
        const { rows, totalMatches } = yield* searchNotes(personal, {
          query: "postgres",
          limit: 7,
        });
        return { returned: rows.length, totalMatches };
      }),
    );
    expect(result).toEqual({ returned: 7, totalMatches: 30 });
  });

  it("CONTRACT: returns 5 notes when no limit is given", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO note (space_id, title, body, occurred_at, source)
          SELECT 'personal', 'Note ' || g, 'postgres is mentioned here', now(), 'test'
          FROM generate_series(1, 30) AS g
        `;
        const { rows, totalMatches } = yield* searchNotes(personal, { query: "postgres" });
        return { returned: rows.length, totalMatches };
      }),
    );
    expect(result).toEqual({ returned: 5, totalMatches: 30 });
  });

  it("returns provenance on every row", async () => {
    const row = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Sourced",
          body: "postgres note",
          source: "claude-desktop",
          sourceRef: "conv_42",
        });
        const { rows } = yield* searchNotes(personal, { query: "postgres" });
        return rows[0];
      }),
    );
    expect(row?.source).toBe("claude-desktop");
    expect(row?.sourceRef).toBe("conv_42");
  });

  it("finds a note that lacks one of the query words", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "PDF quote verification",
          body: "The Snodgrass book on temporal tables exports glyph names, not Unicode.",
          source: "t",
        });
        const { rows } = yield* searchNotes(personal, {
          query: "Snodgrass temporal database PDF glyph",
        });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["PDF quote verification"]);
  });

  it("CONTRACT: ranks a note with more of the query's words above one repeating a word", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Repeats one word",
          body: "pdf ".repeat(12),
          source: "t",
        });
        yield* rememberNote(personal, {
          title: "Holds most of the words",
          body: "Snodgrass wrote about temporal things and the file has a glyph problem.",
          source: "t",
        });
        const { rows } = yield* searchNotes(personal, {
          query: "Snodgrass temporal database PDF glyph",
        });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Holds most of the words", "Repeats one word"]);
  });

  it("keeps any-word matching inside the read list", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedNotes;
        // ACME is only in the work note, which a broken filter would return.
        const { rows } = yield* searchNotes(personal, { query: "acme postgres" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Datastore decision"]);
  });

  it("keeps hiding a superseded note under any-word matching", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const first = yield* rememberNote(personal, {
          title: "Draft",
          body: "Postgres maybe.",
          source: "t",
        });
        const second = yield* rememberNote(personal, {
          title: "Final",
          body: "Postgres definitely.",
          source: "t",
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE note SET superseded_by = ${second} WHERE id = ${first}`;
        const { rows } = yield* searchNotes(personal, { query: "postgres nothing" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Final"]);
  });

  // Each fixture holds the searched word only inside its path or URL, with no
  // plain-text copy: a title or body word would match for the wrong reason.
  it("CONTRACT: finds a hyphenated name that a note mentions only inside a path", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Probe result",
          body: "It landed in <scratch-repo>/.claude/agent-memory-local/zz-memprobe/probe-note.md today.",
          source: "t",
        });
        const { rows } = yield* searchNotes(personal, { query: "agent-memory-local" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Probe result"]);
  });

  it("finds a file's name inside a path, and a word inside a URL", async () => {
    const found = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Code pointer",
          body: "See src/services/note-store.ts at line 5.",
          source: "t",
        });
        yield* rememberNote(personal, {
          title: "Link",
          body: "See https://github.com/examplecorp/lontar/pull/104 for it.",
          source: "t",
        });
        const titles = (query: string) =>
          searchNotes(personal, { query }).pipe(Effect.map(({ rows }) => rows.map((r) => r.title)));
        return { file: yield* titles("note-store"), url: yield* titles("examplecorp") };
      }),
    );
    expect(found).toEqual({ file: ["Code pointer"], url: ["Link"] });
  });

  it("CONTRACT: splits a path in the query the way note.search splits one", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Plain mention",
          body: "The note-store module owns this.",
          source: "t",
        });
        const { rows } = yield* searchNotes(personal, { query: "src/services/note-store.ts" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Plain mention"]);
  });

  it("CONTRACT: ranks an exact version above a note holding only its digits", async () => {
    const titles = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Scattered digits",
          body: "There were 2 of them, 1 was bad, 286 in all, and 2 and 1 again.",
          source: "t",
        });
        yield* rememberNote(personal, {
          title: "Exact version",
          body: "Measured on 2.1.286 of the tool.",
          source: "t",
        });
        const { rows } = yield* searchNotes(personal, { query: "2.1.286" });
        return rows.map((r) => r.title);
      }),
    );
    expect(titles).toEqual(["Exact version", "Scattered digits"]);
  });

  it("reports no matches as zero, not as a missing total", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedNotes;
        return yield* searchNotes(personal, { query: "nonexistent" });
      }),
    );
    expect(result).toEqual({ rows: [], totalMatches: 0 });
  });

  it("treats tsquery syntax in a query as plain text", async () => {
    const found = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberNote(personal, {
          title: "Hostile fixture",
          body: "See http://x.com/a?b=1&c=2 for details.",
          source: "t",
        });
        const hostile = ["a & b | !c", "foo:* 'bar'", "')", "(((", "<->", "\\", "wor'd \\x"];
        yield* Effect.forEach(hostile, (query) => searchNotes(personal, { query }));
        const search = (query: string) =>
          searchNotes(personal, { query }).pipe(Effect.map(({ rows }) => rows.length));
        return {
          injection: yield* search("'; DROP TABLE note; --"),
          stopWordsOnly: yield* search("the and of"),
          lexemeHoldingAnAmpersand: yield* search("http://x.com/a?b=1&c=2"),
          tableSurvives: yield* search("fixture"),
        };
      }),
    );
    expect(found).toEqual({
      injection: 0,
      stopWordsOnly: 0,
      lexemeHoldingAnAmpersand: 1,
      tableSurvives: 1,
    });
  });
});

describe("forgetNote", () => {
  it("succeeds on an absent id", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* forgetNote(
          personal,
          Schema.decodeUnknownSync(NoteId)("33333333-3333-4333-8333-333333333333"),
        ).pipe(
          Effect.as("succeeded"),
          Effect.catchAll(() => Effect.succeed("failed")),
        );
      }),
    );
    expect(outcome).toBe("succeeded");
  });
  it("CONTRACT: refuses to delete across the space wall", async () => {
    // Mirrors fact-revise.integration.test.ts's equivalent for facts. Without
    // this, deleting `AND space_id = ${writeSpace(scope)}` from forgetNote's
    // DELETE leaves the entire suite green -- a silent, permanent cross-space
    // data loss on the one destructive tool in the system.
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        const id = yield* rememberNote(personal, {
          title: "private",
          body: "personal note body",
          source: "t",
        });
        const deleted = yield* forgetNote(work, id);
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM note WHERE id = ${id}`;
        return { deleted, remaining: Number(rows[0]?.n ?? 0) };
      }),
    );
    expect(outcome.remaining).toBe(1);
    expect(outcome.deleted).toBe(false);
  });
});
