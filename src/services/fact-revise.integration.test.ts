import { SqlClient } from "@effect/sql";
import { DateTime, Deferred, Effect, Fiber, Schedule, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { FactId, SpaceId } from "../schema/ids.js";
import { unsafeMakeSpaceScope } from "../schema/space-scope.js";
import { forgetFact, recallFacts, rememberFact, reviseFact } from "./fact-store.js";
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

describe("reviseFact", () => {
  const actorsOf = (id: string) =>
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ source: string; ended_by: string | null; corrected_by: string | null }>`
        SELECT source, ended_by, corrected_by FROM fact WHERE id = ${id}
      `,
    ).pipe(Effect.map((rows) => rows[0]));

  const since2026 = DateTime.unsafeMake("2026-01-01T00:00:00Z");

  it("CONTRACT: a retirement records its source, one column per reason, and leaves source alone", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const toEnd = yield* rememberFact(personal, {
          statement: "lives in Jakarta",
          source: "claude-code",
          validFrom: since2026,
        });
        const toCorrect = yield* rememberFact(personal, {
          statement: "born in 1990",
          source: "claude-code",
          validFrom: since2026,
        });
        yield* reviseFact(personal, { id: toEnd, reason: "ended", source: "hermes" });
        yield* reviseFact(personal, { id: toCorrect, reason: "corrected", source: "hermes" });
        return [yield* actorsOf(toEnd), yield* actorsOf(toCorrect)];
      }),
    );
    expect(rows).toEqual([
      { source: "claude-code", ended_by: "hermes", corrected_by: null },
      { source: "claude-code", ended_by: null, corrected_by: "hermes" },
    ]);
  });

  it("CONTRACT: correcting an ended fact keeps the first actor, and the successor carries it", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, {
          statement: "v1",
          source: "claude-code",
          validFrom: since2026,
        });
        yield* reviseFact(personal, { id, reason: "ended", source: "claude-ai" });
        const successor = yield* reviseFact(personal, {
          id,
          reason: "corrected",
          replacement: "v2",
          source: "hermes",
        });
        return [yield* actorsOf(id), yield* actorsOf(successor ?? "")];
      }),
    );
    expect(rows).toEqual([
      { source: "claude-code", ended_by: "claude-ai", corrected_by: "hermes" },
      { source: "hermes", ended_by: "claude-ai", corrected_by: null },
    ]);
  });

  it("an ended successor starts with neither actor", async () => {
    const successor = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, {
          statement: "v1",
          source: "claude-code",
          validFrom: since2026,
        });
        const next = yield* reviseFact(personal, {
          id,
          reason: "ended",
          replacement: "v2",
          source: "hermes",
        });
        return yield* actorsOf(next ?? "");
      }),
    );
    expect(successor).toEqual({ source: "hermes", ended_by: null, corrected_by: null });
  });

  it("'ended' writes valid_to and leaves invalidated_at null", async () => {
    const row = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        // Backdated so the CHECK (valid_to >= valid_from) holds against the
        // "ended" revision below regardless of wall-clock "now" at test time.
        const id = yield* rememberFact(personal, {
          statement: "works at Acme",
          source: "t",
          validFrom: DateTime.unsafeMake("2026-01-01T00:00:00Z"),
        });
        yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "ended",
          at: DateTime.unsafeMake("2026-03-01T00:00:00Z"),
        });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ valid_to: Date | null; invalidated_at: Date | null }>`
          SELECT valid_to, invalidated_at FROM fact WHERE id = ${id}
        `;
        return rows[0];
      }),
    );
    expect(row?.valid_to).not.toBeNull();
    expect(row?.invalidated_at).toBeNull();
  });

  it("'corrected' writes invalidated_at and leaves valid_to null", async () => {
    const row = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, { statement: "title is Manager", source: "t" });
        yield* reviseFact(personal, { id, reason: "corrected", source: "t" });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ valid_to: Date | null; invalidated_at: Date | null }>`
          SELECT valid_to, invalidated_at FROM fact WHERE id = ${id}
        `;
        return rows[0];
      }),
    );
    expect(row?.invalidated_at).not.toBeNull();
    expect(row?.valid_to).toBeNull();
  });

  it("inserts the replacement carrying supersedes", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        // Backdated so the CHECK (valid_to >= valid_from) holds against the
        // "ended" revision below regardless of wall-clock "now" at test time.
        const original = yield* rememberFact(personal, {
          statement: "works at Acme",
          source: "t",
          validFrom: DateTime.unsafeMake("2026-01-01T00:00:00Z"),
        });
        const replacement = yield* reviseFact(personal, {
          source: "t",
          id: original,
          reason: "ended",
          at: DateTime.unsafeMake("2026-03-01T00:00:00Z"),
          replacement: "works at Globex",
        });
        const current = yield* recallFacts(personal, {});
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ supersedes: string | null }>`
          SELECT supersedes FROM fact WHERE id = ${replacement}
        `;
        return {
          statements: current.facts.map((f) => f.statement),
          supersedes: rows[0]?.supersedes,
          original,
        };
      }),
    );
    expect(result.statements).toEqual(["works at Globex"]);
    expect(result.supersedes).toBe(result.original);
  });

  it("carries the original's subject forward onto the replacement", async () => {
    const statements = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const original = yield* rememberFact(personal, {
          statement: "uses pnpm",
          subject: "tooling",
          source: "t",
        });
        yield* reviseFact(personal, {
          source: "t",
          id: original,
          reason: "corrected",
          replacement: "uses bun",
        });
        const result = yield* recallFacts(personal, { subject: "tooling" });
        return result.facts.map((f) => f.statement);
      }),
    );
    // A subject-scoped recall must still find the fact after it is revised with
    // a replacement — the successor must not silently lose its subject.
    expect(statements).toEqual(["uses bun"]);
  });

  it("CONTRACT: revise_fact with a replacement retires and inserts in ONE transaction", async () => {
    const state = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const original = yield* rememberFact(personal, { statement: "works at Acme", source: "t" });

        // Force the INSERT half to fail: the replacement breaks the 500-char CHECK.
        // If the two statements were not one transaction, the UPDATE would have
        // committed and we would be left with ZERO current facts.
        const outcome = yield* reviseFact(personal, {
          source: "t",
          id: original,
          reason: "ended",
          replacement: "x".repeat(501),
        }).pipe(
          Effect.as("accepted"),
          Effect.catchAll(() => Effect.succeed("rejected")),
        );

        const current = yield* recallFacts(personal, {});
        return { outcome, statements: current.facts.map((f) => f.statement) };
      }),
    );

    expect(state.outcome).toBe("rejected");
    // The original must still be current — the retirement rolled back with the insert.
    expect(state.statements).toEqual(["works at Acme"]);
  });

  it("never leaves two current facts after a successful replacement", async () => {
    const count = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const original = yield* rememberFact(personal, { statement: "v1", source: "t" });
        yield* reviseFact(personal, {
          id: original,
          reason: "corrected",
          replacement: "v2",
          source: "t",
        });
        const current = yield* recallFacts(personal, {});
        return current.facts.length;
      }),
    );
    expect(count).toBe(1);
  });

  it("CONTRACT: a fact cannot supersede a fact in another space", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const personalFact = yield* rememberFact(personal, { statement: "private", source: "t" });
        // A work-scoped revise must not reach into personal, even though work
        // can READ personal. Widening is read-only.
        return yield* reviseFact(work, {
          source: "t",
          id: personalFact,
          reason: "corrected",
          replacement: "leaked",
        }).pipe(
          Effect.as("accepted"),
          Effect.catchAll(() => Effect.succeed("rejected")),
        );
      }),
    );
    expect(outcome).toBe("rejected");
  });

  it("CONTRACT: refuses to end a fact before it began, with the typed range error", async () => {
    // `at` is model-supplied through the revise_fact tool, so nothing upstream
    // stops it preceding the fact's own valid_from. Without an application
    // guard this reaches the `fact_valid_range` CHECK and comes back as an
    // opaque SqlError, which the model cannot act on.
    const state = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, {
          statement: "works at Acme",
          source: "t",
          validFrom: DateTime.unsafeMake("2026-06-01T00:00:00Z"),
        });
        const tag = yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "ended",
          at: DateTime.unsafeMake("2026-01-01T00:00:00Z"),
        }).pipe(
          Effect.as("accepted"),
          Effect.catchAll((error) => Effect.succeed(error._tag)),
        );
        const current = yield* recallFacts(personal, {});
        return { tag, statements: current.facts.map((f) => f.statement) };
      }),
    );
    expect(state.tag).toBe("InvalidTemporalRange");
    // The transaction rolled back, so the fact is untouched and still current.
    expect(state.statements).toEqual(["works at Acme"]);
  });

  it("accepts an `at` exactly equal to valid_from — the range is inclusive", async () => {
    const tag = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const at = DateTime.unsafeMake("2026-06-01T00:00:00Z");
        const id = yield* rememberFact(personal, {
          statement: "works at Acme",
          source: "t",
          validFrom: at,
        });
        return yield* reviseFact(personal, { id, reason: "ended", at, source: "t" }).pipe(
          Effect.as("accepted"),
          Effect.catchAll((error) => Effect.succeed(error._tag)),
        );
      }),
    );
    expect(tag).toBe("accepted");
  });

  it("does not range-check a 'corrected' revision — it writes invalidated_at, not valid_to", async () => {
    // 'corrected' says the statement was never true; the transaction time it
    // lands at has no ordering relationship with the fact's world-time start.
    const tag = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, {
          statement: "title is Manager",
          source: "t",
          validFrom: DateTime.unsafeMake("2026-06-01T00:00:00Z"),
        });
        return yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "corrected",
          at: DateTime.unsafeMake("2026-01-01T00:00:00Z"),
        }).pipe(
          Effect.as("accepted"),
          Effect.catchAll((error) => Effect.succeed(error._tag)),
        );
      }),
    );
    expect(tag).toBe("accepted");
  });

  it("fails with FactNotFound on an unknown id", async () => {
    const tag = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* reviseFact(personal, {
          source: "t",
          id: Schema.decodeUnknownSync(FactId)("11111111-1111-4111-8111-111111111111"),
          reason: "corrected",
        }).pipe(
          Effect.as("accepted"),
          Effect.catchTag("FactNotFound", () => Effect.succeed("FactNotFound")),
          Effect.catchAll(() => Effect.succeed("other")),
        );
      }),
    );
    expect(tag).toBe("FactNotFound");
  });

  it("CONTRACT: refuses to end a fact that has already ended", async () => {
    // The model keeps ids it saw in an earlier recall render, and revise_fact is
    // annotated idempotentHint:false, so a retry or a second correction can
    // re-target an already-retired fact. Without a state guard the UPDATE
    // overwrites valid_to and a SECOND successor is inserted -- leaving two rows
    // with valid_to IS NULL AND invalidated_at IS NULL, i.e. two contradictory
    // "current" facts, the exact state the single transaction exists to prevent.
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, {
          statement: "works at Acme",
          source: "t",
          validFrom: DateTime.unsafeMake("2020-01-01T00:00:00Z"),
        });
        yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "ended",
          at: DateTime.unsafeMake("2023-01-01T00:00:00Z"),
          replacement: "works at Globex",
        });
        const tag = yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "ended",
          at: DateTime.unsafeMake("2024-01-01T00:00:00Z"),
          replacement: "works at Contoso",
        }).pipe(
          Effect.as("accepted"),
          Effect.catchAll((e) => Effect.succeed(e._tag)),
        );
        const current = yield* recallFacts(personal, {});
        return { tag, current: current.facts.map((f) => f.statement).sort() };
      }),
    );
    expect(outcome.current).toEqual(["works at Globex"]);
    expect(outcome.tag).toBe("FactAlreadyRetired");
  });

  it("CONTRACT: 'corrected' carries the original's valid_to to the successor", async () => {
    // reviseFact's comment promises the successor "inherits the original's
    // validity window". A window is [valid_from, valid_to) -- inheriting only
    // the start silently RESURRECTS a fact that had already ended, because the
    // successor lands with valid_to NULL and so matches the `current` filter.
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        const id = yield* rememberFact(personal, {
          statement: "worked at Acme",
          source: "t",
          validFrom: DateTime.unsafeMake("2020-01-01T00:00:00Z"),
        });
        yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "ended",
          at: DateTime.unsafeMake("2023-01-01T00:00:00Z"),
        });
        // Correcting the WORDING of an already-ended fact is legitimate; it must
        // not change when the fact stopped being true.
        const successor = yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "corrected",
          replacement: "worked at ACME Corp",
        });
        const rows = yield* sql<{ valid_to: Date | null }>`
          SELECT valid_to FROM fact WHERE id = ${successor}
        `;
        const current = yield* recallFacts(personal, {});
        return { validTo: rows[0]?.valid_to ?? null, currentCount: current.facts.length };
      }),
    );
    expect(outcome.validTo).not.toBeNull();
    expect(outcome.currentCount).toBe(0);
  });

  it("CONTRACT: a corrected fact is terminal; any later revision fails FactAlreadyRetired", async () => {
    // 'corrected' retires a fact on the BELIEF axis: it was never true, so
    // nothing may revise it again. Without the invalidated_at guard, 'ended'
    // would pass the valid_to guard (a corrected fact keeps valid_to NULL), and
    // either reason would insert a SECOND successor beside the first: two
    // contradictory "current" facts.
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, {
          statement: "title is Manager",
          source: "t",
          validFrom: DateTime.unsafeMake("2026-01-01T00:00:00Z"),
        });
        yield* reviseFact(personal, {
          source: "t",
          id,
          reason: "corrected",
          replacement: "title is Director",
        });
        const attempt = (reason: "corrected" | "ended") =>
          reviseFact(personal, {
            source: "t",
            id,
            reason,
            at: DateTime.unsafeMake("2026-06-01T00:00:00Z"),
            replacement: "title is VP",
          }).pipe(
            Effect.as("accepted"),
            Effect.catchTag("FactAlreadyRetired", (e) =>
              Effect.succeed(`FactAlreadyRetired:${e.retiredBy}`),
            ),
            Effect.catchAll((e) => Effect.succeed(e._tag)),
          );
        const ended = yield* attempt("ended");
        const corrected = yield* attempt("corrected");
        const current = yield* recallFacts(personal, {});
        return { ended, corrected, statements: current.facts.map((f) => f.statement) };
      }),
    );
    expect(outcome.ended).toBe("FactAlreadyRetired:corrected");
    expect(outcome.corrected).toBe("FactAlreadyRetired:corrected");
    expect(outcome.statements).toEqual(["title is Director"]);
  });

  it("CONTRACT: concurrent revisions of one fact leave exactly one successor", async () => {
    // Each Claude Code session runs its own MCP server against the same
    // database, so two revisions of one fact can genuinely race. Without the
    // `FOR UPDATE` in reviseFact both read the fact as current, both pass the
    // state guards, and the second UPDATE waits for the first, then lands
    // anyway: two successors, two "current" facts. A blocker transaction holds
    // the row until BOTH revisions are waiting on it, so the interleaving is
    // forced rather than left to timing.
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        const id = yield* rememberFact(personal, {
          statement: "works at Acme",
          source: "t",
          validFrom: DateTime.unsafeMake("2020-01-01T00:00:00Z"),
        });

        const holding = yield* Deferred.make<undefined>();
        const release = yield* Deferred.make<undefined>();
        const blocker = yield* Effect.fork(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT id FROM fact WHERE id = ${id} FOR UPDATE`;
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* Deferred.await(holding);

        const revise = (replacement: string) =>
          reviseFact(personal, {
            source: "t",
            id,
            reason: "ended",
            at: DateTime.unsafeMake("2024-01-01T00:00:00Z"),
            replacement,
          }).pipe(
            Effect.as("accepted"),
            Effect.catchAll((e) => Effect.succeed(e._tag)),
          );
        const first = yield* Effect.fork(revise("works at Globex"));
        const second = yield* Effect.fork(revise("works at Contoso"));

        // Wait until both revisions are parked on a lock, whichever statement
        // parks them, before the blocker lets go. This needs four pool
        // connections at once (blocker, two revisions, this poll); the default
        // pool of 10 has room, a cap below four would stall here. The 5 s
        // timeout sits under the test's own 20 s one, so a stall fails with a
        // TimeoutException instead of vitest's bare test timeout.
        yield* sql<{ waiting: number }>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `.pipe(
          Effect.repeat({
            until: (rows) => rows.some((row) => row.waiting >= 2),
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(blocker);

        const tags = (yield* Fiber.joinAll([first, second])).sort();
        const current = yield* recallFacts(personal, {});
        return { tags, statements: current.facts.map((f) => f.statement) };
      }),
    );
    expect(outcome.tags).toEqual(["FactAlreadyRetired", "accepted"]);
    expect(outcome.statements).toHaveLength(1);
  }, 20_000);
});

describe("forgetFact", () => {
  it("hard-deletes an existing fact", async () => {
    const remaining = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, { statement: "delete me", source: "t" });
        yield* forgetFact(personal, id);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM fact`;
        return Number(rows[0]?.n ?? -1);
      }),
    );
    expect(remaining).toBe(0);
  });

  it("CONTRACT: forget on an absent id succeeds", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* forgetFact(
          personal,
          Schema.decodeUnknownSync(FactId)("22222222-2222-4222-8222-222222222222"),
        ).pipe(
          Effect.as("succeeded"),
          Effect.catchAll(() => Effect.succeed("failed")),
        );
      }),
    );
    // The caller wanted it gone; it is gone. Erroring would push identical
    // catch-and-ignore handling onto every caller.
    expect(outcome).toBe("succeeded");
  });

  it("refuses to delete across the space wall", async () => {
    const remaining = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, { statement: "private", source: "t" });
        yield* forgetFact(work, id);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM fact`;
        return Number(rows[0]?.n ?? -1);
      }),
    );
    // forget is scoped to the WRITE space, so the personal row survives — and
    // per contract #4 the call still succeeds rather than erroring.
    expect(remaining).toBe(1);
  });
});
