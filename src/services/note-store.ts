import { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { DateTime, Effect, Schema } from "effect";
import type { SpaceId } from "../schema/ids.js";
import { NoteId } from "../schema/ids.js";
import type { SpaceScope } from "../schema/space-scope.js";
import { readList, writeSpace } from "../schema/space-scope.js";

/**
 * Notes can hold 100 000 characters each, so an uncapped FTS dump would dwarf
 * the context window. Facts dump wholesale by design; notes do not. Search
 * matches on any query word and returns whole bodies, so the default stays
 * small; `totalMatches` tells the caller when to raise it.
 */
export const DEFAULT_NOTE_LIMIT = 5;

/**
 * A stored note with no query-specific decoration. `export` needs exactly these
 * columns; `searchNotes` adds a relevance `rank` on top.
 */
export interface NoteRecord {
  readonly id: NoteId;
  readonly title: string;
  readonly body: string;
  readonly occurredAt: Date;
  readonly recordedAt: Date;
  readonly supersededBy: string | null;
  readonly source: string;
  readonly sourceRef: string | null;
}

export interface NoteRow extends NoteRecord {
  readonly rank: number;
}

/** One page of notes, best first, and how many notes matched in all. */
export interface NoteSearchResult {
  readonly rows: readonly NoteRow[];
  readonly totalMatches: number;
}

export interface RememberNoteInput {
  readonly title: string;
  readonly body: string;
  readonly occurredAt?: DateTime.Utc | undefined;
  readonly source: string;
  readonly sourceRef?: string | undefined;
}

export interface SearchNotesOptions {
  readonly query: string;
  readonly limit?: number | undefined;
  readonly asOf?: DateTime.Utc | undefined;
}

interface RawNote {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly occurred_at: Date;
  readonly recorded_at: Date;
  readonly superseded_by: string | null;
  readonly source: string;
  readonly source_ref: string | null;
  readonly rank: number;
}

const toRecord = (raw: Omit<RawNote, "rank">): NoteRecord => ({
  id: Schema.decodeUnknownSync(NoteId)(raw.id),
  title: raw.title,
  body: raw.body,
  occurredAt: raw.occurred_at,
  recordedAt: raw.recorded_at,
  supersededBy: raw.superseded_by,
  source: raw.source,
  sourceRef: raw.source_ref,
});

const toRow = (raw: RawNote): NoteRow => ({ ...toRecord(raw), rank: raw.rank });

export const rememberNote = (
  scope: SpaceScope,
  input: RememberNoteInput,
): Effect.Effect<NoteId, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const occurredAt = input.occurredAt ?? DateTime.unsafeNow();

    const rows = yield* sql<{ id: string }>`
      INSERT INTO note (space_id, title, body, occurred_at, source, source_ref)
      VALUES (
        ${writeSpace(scope)},
        ${input.title},
        ${input.body},
        ${DateTime.toDate(occurredAt)},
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
      return yield* Effect.die(new Error("INSERT INTO note ... RETURNING id produced no row"));
    }
    return Schema.decodeUnknownSync(NoteId)(inserted.id);
  });

export const searchNotes = (
  scope: SpaceScope,
  options: SearchNotesOptions,
): Effect.Effect<NoteSearchResult, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const limit = options.limit ?? DEFAULT_NOTE_LIMIT;

    const clauses = [sql`space_id IN ${sql.in(readList(scope))}`, sql`search @@ terms.any_word`];

    if (options.asOf === undefined) {
      // Current view: the superseded draft is hidden.
      clauses.push(sql`superseded_by IS NULL`);
    } else {
      // Historical view: supersession is irrelevant, occurrence time is not.
      clauses.push(sql`occurred_at <= ${DateTime.toDate(options.asOf)}`);
    }

    // A note matches on any query word. plainto_tsquery joins words with ' & ';
    // swapping that joiner in its own canonical output is safe because Postgres
    // quotes every lexeme and no lexeme holds a space. Never build this string
    // from the query itself: raw tsquery syntax in user text is a syntax error.
    //
    // Words matched sort first because ts_rank_cd under OR rewards repetition:
    // one word written 12 times scores 1.2, four words of five score 0.4.
    const raw = yield* sql<RawNote & { readonly total_matches: string }>`
      WITH terms AS (
        SELECT replace(plainto_tsquery('english', q)::text, ' & ', ' | ')::tsquery
                 || replace(plainto_tsquery('english', split)::text, ' & ', ' | ')::tsquery
                 AS any_word,
               tsvector_to_array(to_tsvector('english', q) || to_tsvector('english', split))
                 AS lexemes
        FROM (
          -- The same split as note.search's second copy (migration 0005).
          SELECT ${options.query}::text AS q, translate(${options.query}::text, '/.', '  ') AS split
        ) AS input
      )
      SELECT id, title, body, occurred_at, recorded_at, superseded_by, source, source_ref,
             ts_rank_cd(search, terms.any_word) AS rank,
             length(search) - length(ts_delete(search, terms.lexemes)) AS words_matched,
             count(*) OVER () AS total_matches
      FROM note, terms
      WHERE ${sql.and(clauses)}
      ORDER BY words_matched DESC, rank DESC, occurred_at DESC
      LIMIT ${limit}
    `;

    return { rows: raw.map(toRow), totalMatches: Number(raw[0]?.total_matches ?? 0) };
  });

/**
 * Hard delete. Absent ids succeed, exactly as forgetFact does, and the boolean
 * carries the same meaning: whether a row was actually removed, so a caller can
 * distinguish "gone" from "not yours to delete".
 */
export const forgetNote = (
  scope: SpaceScope,
  id: NoteId,
): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const deleted = yield* sql<{ id: string }>`
      DELETE FROM note WHERE id = ${id} AND space_id = ${writeSpace(scope)} RETURNING id
    `;
    return deleted.length > 0;
  });

/**
 * Every note in ONE space: superseded rows included, no text query, no cap.
 * `searchNotes` cannot serve this — it requires a text query and applies
 * DEFAULT_NOTE_LIMIT, so it can only ever return a ranked subset.
 *
 * Takes a SpaceId rather than a SpaceScope, for the same reason `allFacts` does.
 */
export const allNotes = (
  spaceId: SpaceId,
): Effect.Effect<readonly NoteRecord[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const raw = yield* sql<Omit<RawNote, "rank">>`
      SELECT id, title, body, occurred_at, recorded_at, superseded_by, source, source_ref
      FROM note
      WHERE space_id = ${spaceId}
      ORDER BY occurred_at ASC, recorded_at ASC
    `;
    return raw.map(toRecord);
  });
