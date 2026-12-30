import { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { DateTime, Effect, Schema } from "effect";
import { renderFactLine } from "../domain/fact-line.js";
import type { TemporalFilter } from "../domain/temporal.js";
import {
  beliefAt,
  currentBelief,
  validateRange,
  worldAndBeliefAt,
  worldAt,
} from "../domain/temporal.js";
import {
  FactAlreadyRetired,
  FactNotFound,
  InvalidRecallLimit,
  type InvalidTemporalRange,
} from "../errors/app-error.js";
import type { SpaceId } from "../schema/ids.js";
import { FactId } from "../schema/ids.js";
import type { SpaceScope } from "../schema/space-scope.js";
import { readList, writeSpace } from "../schema/space-scope.js";

/**
 * The most facts one recall returns. This and `FACT_LINES_CAP` are both tunable;
 * whichever trips first wins (spec section 6).
 */
export const FACT_CAP = 200;

/**
 * The most characters of fact lines one recall returns, counted as rendered.
 * Claude Code shows an MCP text result of up to 50,000 characters whole and only
 * a 2 KB preview of a longer one (measured on 2.1.358), so this leaves 5,000 for
 * the reading rule and the cap warning.
 */
export const FACT_LINES_CAP = 45_000;

export interface FactRow {
  readonly id: FactId;
  readonly statement: string;
  readonly subject: string | null;
  readonly validFrom: Date;
  readonly validTo: Date | null;
  readonly recordedAt: Date;
  readonly invalidatedAt: Date | null;
  readonly supersedes: string | null;
  readonly source: string;
  readonly sourceRef: string | null;
}

/**
 * The export's record: `FactRow` plus the two retiring actors (spec deviation
 * D1). Recall never sees it — its SELECT and render take `FactRow`, so "not
 * rendered by recall" is a property of the type.
 */
export interface FactRecord extends FactRow {
  readonly endedBy: string | null;
  readonly correctedBy: string | null;
}

export interface RememberFactInput {
  readonly statement: string;
  readonly subject?: string | undefined;
  readonly validFrom?: DateTime.Utc | undefined;
  readonly source: string;
  readonly sourceRef?: string | undefined;
}

export interface RecallOptions {
  readonly subject?: string | undefined;
  readonly asOf?: DateTime.Utc | undefined;
  readonly asBelieved?: DateTime.Utc | undefined;
  /**
   * Overrides FACT_CAP for this call only. The MCP path never sets it: the cap
   * protects the context window, and a tool call is exactly the caller that must
   * not be able to opt out. `lontar recall --limit` is for a human at a terminal,
   * and `lontar export` bypasses this function entirely.
   */
  readonly limit?: number | undefined;
}

export interface RecallResult {
  readonly facts: readonly FactRow[];
  readonly capTripped: boolean;
  readonly warning: string | null;
}

interface RawFact {
  readonly id: string;
  readonly statement: string;
  readonly subject: string | null;
  readonly valid_from: Date;
  readonly valid_to: Date | null;
  readonly recorded_at: Date;
  readonly invalidated_at: Date | null;
  readonly supersedes: string | null;
  readonly source: string;
  readonly source_ref: string | null;
}

const toRow = (raw: RawFact): FactRow => ({
  id: Schema.decodeUnknownSync(FactId)(raw.id),
  statement: raw.statement,
  subject: raw.subject,
  validFrom: raw.valid_from,
  validTo: raw.valid_to,
  recordedAt: raw.recorded_at,
  invalidatedAt: raw.invalidated_at,
  supersedes: raw.supersedes,
  source: raw.source,
  sourceRef: raw.source_ref,
});

export const rememberFact = (
  scope: SpaceScope,
  input: RememberFactInput,
): Effect.Effect<FactId, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Section 4: an omitted valid_from is resolved HERE, by the application.
    // The column carries no DEFAULT, so forgetting this line fails loudly
    // rather than degrading the model to uni-temporal.
    const validFrom = input.validFrom ?? DateTime.unsafeNow();

    const rows = yield* sql<{ id: string }>`
      INSERT INTO fact (space_id, statement, subject, valid_from, source, source_ref)
      VALUES (
        ${writeSpace(scope)},
        ${input.statement},
        ${input.subject ?? null},
        ${DateTime.toDate(validFrom)},
        ${input.source},
        ${input.sourceRef ?? null}
      )
      RETURNING id
    `;

    const inserted = rows[0];
    if (inserted === undefined) {
      // `INSERT ... RETURNING id` cannot yield zero rows on success, so reaching
      // here means an invariant is broken. Halt AT the violation instead of
      // manufacturing a `?? ""` that fails UUID decode three lines later as an
      // opaque ParseError defect -- the exact shape D8 exists to eliminate.
      return yield* Effect.die(new Error("INSERT INTO fact ... RETURNING id produced no row"));
    }
    return Schema.decodeUnknownSync(FactId)(inserted.id);
  });

/** Choose the filter the caller asked for; both parameters give a full bi-temporal query. */
const filterFor = (options: RecallOptions): TemporalFilter => {
  // Spec section 6: BOTH parameters is its own question — what we believed at
  // as_believed about the world at as_of — not a precedence contest between
  // them. Checking as_believed first and returning would silently drop as_of.
  if (options.asOf !== undefined && options.asBelieved !== undefined) {
    return worldAndBeliefAt(options.asOf, options.asBelieved);
  }
  if (options.asBelieved !== undefined) {
    return beliefAt(options.asBelieved);
  }
  if (options.asOf !== undefined) {
    return worldAt(options.asOf);
  }
  return currentBelief();
};

// These four predicates must stay in step with domain/temporal.ts, clause
// for clause. A switch rather than a ternary chain so that adding a variant
// to TemporalFilter fails the build here (switch-exhaustiveness-check)
// instead of silently falling into whichever branch happens to be last.
const temporalClause = (sql: SqlClient.SqlClient, filter: TemporalFilter) => {
  switch (filter._tag) {
    case "current":
      return sql`invalidated_at IS NULL AND valid_to IS NULL`;
    case "world":
      return sql`invalidated_at IS NULL
                AND valid_from <= ${DateTime.toDate(filter.at)}
                AND (valid_to IS NULL OR valid_to > ${DateTime.toDate(filter.at)})`;
    case "belief":
      return sql`recorded_at <= ${DateTime.toDate(filter.at)}
                AND (invalidated_at IS NULL OR invalidated_at > ${DateTime.toDate(filter.at)})`;
    case "worldAndBelief":
      return sql`recorded_at <= ${DateTime.toDate(filter.asBelieved)}
                AND (invalidated_at IS NULL OR invalidated_at > ${DateTime.toDate(filter.asBelieved)})
                AND valid_from <= ${DateTime.toDate(filter.asOf)}
                AND (valid_to IS NULL OR valid_to > ${DateTime.toDate(filter.asOf)})`;
  }
};

/**
 * The WHERE clauses of a fact read. A recall and its subject counts share them,
 * so a capped recall's total is of the set the recall was cut from.
 */
const factClauses = (
  sql: SqlClient.SqlClient,
  scope: SpaceScope,
  filter: TemporalFilter,
  subject?: string,
) => {
  const clauses = [sql`space_id IN ${sql.in(readList(scope))}`, temporalClause(sql, filter)];
  if (subject !== undefined) {
    clauses.push(sql`subject = ${subject}`);
  }
  return clauses;
};

export interface SubjectCount {
  readonly subject: string | null;
  readonly count: number;
}

export const subjectLabel = (subject: string | null): string => subject ?? "(untagged)";

export const totalFacts = (counts: readonly SubjectCount[]): number =>
  counts.reduce((sum, c) => sum + c.count, 0);

/** Facts per subject over the scope's read list, untagged facts as a null subject (last). */
const countFactsBySubject = (
  scope: SpaceScope,
  filter: TemporalFilter,
  subject?: string,
): Effect.Effect<readonly SubjectCount[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // count(*) is bigint, which the driver returns as a string; cast to int.
    return yield* sql<SubjectCount>`
      SELECT subject, count(*)::int AS count
      FROM fact
      WHERE ${sql.and(factClauses(sql, scope, filter, subject))}
      GROUP BY subject
      ORDER BY subject ASC NULLS LAST
    `;
  });

/** The phrases that open a capped recall's warning and its list of subjects. */
export const CAP_WARNING_LEAD = "dump-all has been outgrown";
export const SUBJECT_LIST_LEAD = "Facts by subject:";

/**
 * What a capped recall says it left out: the total of `counts` and, when
 * `bySubject` is set, every subject with its count, so that a subject whose
 * facts were all cut can still be asked for by name. `(untagged)` is the
 * exception: it labels the null subject, which no subject filter matches.
 *
 * A capped recall must go on saying so. In single-turn probes of the remember
 * skill's capture mode, the model read the subject it was about to write in
 * every run with this warning, in each form tried (all opening with
 * CAP_WARNING_LEAD), and in none of the runs without it. That held with the
 * warning after the facts and on line 2, where `renderFacts` puts it. The
 * skill's review mode says that output without that lead holds every current
 * fact. Re-run the probe in
 * docs/superpowers/plans/2026-12-08-capture-duplicate-check.md before dropping
 * or moving the warning, or rewording CAP_WARNING_LEAD or that skill sentence.
 */
const capWarning = (shown: number, counts: readonly SubjectCount[], bySubject: boolean): string => {
  const list = counts.map((c) => `${subjectLabel(c.subject)} ${c.count}`).join(", ");
  const subjects = bySubject
    ? ` ${SUBJECT_LIST_LEAD} ${list}. Call recall_facts with a subject to see that subject's facts.`
    : "";
  return `${CAP_WARNING_LEAD}: showing the ${shown} most recently recorded of ${totalFacts(counts)} facts.${subjects} Consider a ranked retriever.`;
};

export const recallFacts = (
  scope: SpaceScope,
  options: RecallOptions,
): Effect.Effect<RecallResult, SqlError | InvalidRecallLimit, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (options.limit !== undefined && options.limit < 0) {
      return yield* Effect.fail(new InvalidRecallLimit({ limit: options.limit }));
    }

    const sql = yield* SqlClient.SqlClient;
    const filter = filterFor(options);
    const cap = options.limit ?? FACT_CAP;

    // Subject filter is applied FIRST, before the cap, per section 6.
    const clauses = factClauses(sql, scope, filter, options.subject);

    // Fetch one past the count cap so "did we exceed it" needs no second query.
    const raw = yield* sql<RawFact>`
      SELECT id, statement, subject, valid_from, valid_to, recorded_at,
             invalidated_at, supersedes, source, source_ref
      FROM fact
      WHERE ${sql.and(clauses)}
      ORDER BY recorded_at DESC
      LIMIT ${cap + 1}
    `;

    const overCount = raw.length > cap;
    const candidates = raw.slice(0, cap).map(toRow);

    // Character cap: accumulate newest-first and stop before crossing the bound.
    const kept: FactRow[] = [];
    let used = 0;
    for (const row of candidates) {
      const cost = renderFactLine(row).length + 1;
      if (used + cost > FACT_LINES_CAP) {
        break;
      }
      used += cost;
      kept.push(row);
    }

    const overLines = kept.length < candidates.length;
    const capTripped = overCount || overLines;

    if (!capTripped) {
      return { facts: kept, capTripped, warning: null };
    }
    const counts = yield* countFactsBySubject(scope, filter, options.subject);
    return {
      facts: kept,
      capTripped,
      warning: capWarning(kept.length, counts, options.subject === undefined),
    };
  });

/**
 * `countFactsBySubject` under current belief. The counts agree with what a
 * subject-filtered recall returns below its cap (recall stops at `FACT_CAP`
 * facts or `FACT_LINES_CAP` characters; the count does not).
 */
export const countCurrentFactsBySubject = (
  scope: SpaceScope,
): Effect.Effect<readonly SubjectCount[], SqlError, SqlClient.SqlClient> =>
  countFactsBySubject(scope, currentBelief());

export interface ReviseFactInput {
  readonly id: FactId;
  /** The discriminator that maps onto the two time axes. Never optional. */
  readonly reason: "corrected" | "ended";
  readonly at?: DateTime.Utc | undefined;
  readonly replacement?: string | undefined;
  /**
   * The retiring call's source, written to `ended_by` or `corrected_by` and as
   * the successor's `source`. Required (spec deviation D2): optional, a future
   * caller that omits it writes NULL — indistinguishable from a pre-0004 row.
   */
  readonly source: string;
  readonly sourceRef?: string | undefined;
}

/**
 * Retires a fact and, when a replacement is supplied, inserts its successor in
 * the SAME transaction. Never two statements: a crash between them leaves two
 * contradictory "current" facts, the exact state the model exists to prevent.
 *
 * Returns the replacement's id, or null when the fact was retired with no successor.
 */
export const reviseFact = (
  scope: SpaceScope,
  input: ReviseFactInput,
): Effect.Effect<
  FactId | null,
  SqlError | FactNotFound | FactAlreadyRetired | InvalidTemporalRange,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = input.at ?? DateTime.unsafeNow();

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Scoped to the WRITE space: read widening never authorizes a write.
        // valid_to and invalidated_at are selected for the state guards below and
        // for the window the 'corrected' successor inherits -- not for display.
        const existing = yield* sql<{
          valid_from: Date;
          valid_to: Date | null;
          invalidated_at: Date | null;
          subject: string | null;
          ended_by: string | null;
        }>`
          SELECT valid_from, valid_to, invalidated_at, subject, ended_by FROM fact
          WHERE id = ${input.id} AND space_id = ${writeSpace(scope)}
          FOR UPDATE
        `;
        const original = existing[0];
        if (original === undefined) {
          return yield* Effect.fail(new FactNotFound({ id: input.id }));
        }

        // Both guards exist because the model re-uses ids it saw in an earlier
        // recall render, and revise_fact is idempotentHint:false -- so a retry or
        // a second correction can legitimately arrive for an already-retired
        // fact. Without them the UPDATE lands again and a SECOND successor is
        // inserted, leaving two rows matching `invalidated_at IS NULL AND
        // valid_to IS NULL`: two contradictory "current" facts, the exact state
        // the single transaction exists to prevent.
        //
        // A corrected fact is retired on the BELIEF axis, which is terminal --
        // nothing may revise it again.
        if (original.invalidated_at !== null) {
          return yield* Effect.fail(
            new FactAlreadyRetired({ id: input.id, retiredBy: "corrected" }),
          );
        }
        // 'ended' is a WORLD-time move, and the world cannot move on twice from
        // the same fact. 'corrected' stays legal here on purpose: fixing the
        // wording of a fact that has already ended is ordinary, and the successor
        // carries its valid_to forward below rather than resurrecting it.
        if (input.reason === "ended" && original.valid_to !== null) {
          return yield* Effect.fail(new FactAlreadyRetired({ id: input.id, retiredBy: "ended" }));
        }

        if (input.reason === "ended") {
          // `at` is model-supplied and may precede the fact's own start, which
          // the `fact_valid_range` CHECK would reject as an opaque SqlError.
          // unsafeFromDate is safe on this value specifically: it is a NOT NULL
          // timestamptz the driver just materialized, not untrusted input.
          yield* validateRange(DateTime.unsafeFromDate(original.valid_from), at);
          yield* sql`
            UPDATE fact SET valid_to = ${DateTime.toDate(at)}, ended_by = ${input.source}
            WHERE id = ${input.id} AND space_id = ${writeSpace(scope)}
          `;
        } else {
          yield* sql`
            UPDATE fact SET invalidated_at = ${DateTime.toDate(at)}, corrected_by = ${input.source}
            WHERE id = ${input.id} AND space_id = ${writeSpace(scope)}
          `;
        }

        if (input.replacement === undefined) {
          return null;
        }

        // 'ended' means the world moved at `at`, so the successor starts there and
        // is open-ended. 'corrected' means the statement was wrong all along, so
        // the successor inherits the original's validity window -- BOTH bounds.
        // Carrying only valid_from would silently resurrect a fact that had
        // already ended, because a NULL valid_to matches the `current` filter.
        const validFrom = input.reason === "ended" ? DateTime.toDate(at) : original.valid_from;
        const validTo = input.reason === "ended" ? null : original.valid_to;
        // A corrected successor inherits the window, so it inherits who ended
        // it. An ended successor starts open, with neither actor; corrected_by
        // is never written on insert.
        const successorEndedBy = input.reason === "ended" ? null : original.ended_by;

        const inserted = yield* sql<{ id: string }>`
          INSERT INTO fact (space_id, statement, subject, valid_from, valid_to, source, source_ref, supersedes, ended_by)
          VALUES (
            ${writeSpace(scope)},
            ${input.replacement},
            ${original.subject},
            ${validFrom},
            ${validTo},
            ${input.source},
            ${input.sourceRef ?? null},
            ${input.id},
            ${successorEndedBy}
          )
          RETURNING id
        `;

        const successor = inserted[0];
        if (successor === undefined) {
          // Same invariant as rememberFact's insert; see the note there.
          return yield* Effect.die(new Error("INSERT INTO fact ... RETURNING id produced no row"));
        }
        return Schema.decodeUnknownSync(FactId)(successor.id);
      }),
    );
  });

/**
 * Hard delete — the right-to-be-forgotten path. Deleting an absent id SUCCEEDS
 * (spec section 8): the caller wanted it gone and it is gone.
 *
 * Returns whether a row was actually removed. Not an error either way, but the
 * caller must be able to tell the difference: read widening means an id the
 * scope may READ can be handed here, where the DELETE is scoped to the WRITE
 * space and matches nothing. Reporting that as a deletion is a false
 * confirmation on the one path where being wrong is unrecoverable.
 */
export const forgetFact = (
  scope: SpaceScope,
  id: FactId,
): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const deleted = yield* sql<{ id: string }>`
      DELETE FROM fact WHERE id = ${id} AND space_id = ${writeSpace(scope)} RETURNING id
    `;
    return deleted.length > 0;
  });

/**
 * Every fact in ONE space, with NO temporal filter: ended and corrected rows are
 * exactly what an export must preserve, since together they ARE the record of
 * both axes. `recallFacts` cannot serve this — its narrowest filter is still
 * `currentBelief()`, which hides every row an export exists to keep.
 *
 * Takes a SpaceId, not a SpaceScope, deliberately. An export is a backup of one
 * space; routing it through a scope's read list would copy a read-widened space's
 * facts into the exporting space's directory and duplicate them on restore.
 */
export const allFacts = (
  spaceId: SpaceId,
): Effect.Effect<readonly FactRecord[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const raw = yield* sql<RawFact & { ended_by: string | null; corrected_by: string | null }>`
      SELECT id, statement, subject, valid_from, valid_to, recorded_at,
             invalidated_at, supersedes, source, source_ref, ended_by, corrected_by
      FROM fact
      WHERE space_id = ${spaceId}
      ORDER BY recorded_at ASC
    `;
    return raw.map((raw) => ({
      ...toRow(raw),
      endedBy: raw.ended_by,
      correctedBy: raw.corrected_by,
    }));
  });
