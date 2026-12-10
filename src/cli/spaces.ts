import { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Effect, Schema } from "effect";
import type { ParseError } from "effect/ParseResult";
import { SpaceNotFound } from "../errors/app-error.js";
import { SpaceId } from "../schema/ids.js";

export const createSpace = (
  id: string,
  label: string,
): Effect.Effect<void, SqlError | ParseError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Validate before touching the database so a bad id reports a readable
    // message rather than a CHECK violation. decodeUnknown (not the Sync
    // variant) keeps the failure in the Effect error channel — the Sync form
    // throws synchronously inside Effect.gen, which Effect treats as an
    // unrecoverable defect that Effect.catchAll cannot intercept.
    const spaceId = yield* Schema.decodeUnknown(SpaceId)(id);
    yield* sql`
      INSERT INTO space (id, label) VALUES (${spaceId}, ${label})
      ON CONFLICT (id) DO NOTHING
    `;
  });

/**
 * Drops a space only when it holds no memories. usage_event cascades because
 * telemetry is derived and disposable; facts and notes require an explicit
 * `forget` so removing a space cannot silently destroy content. An id with no
 * `space` row fails with `SpaceNotFound` rather than reporting a drop.
 */
export const forgetSpace = (
  id: string,
): Effect.Effect<void, SqlError | ParseError | SpaceNotFound | Error, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const spaceId = yield* Schema.decodeUnknown(SpaceId)(id);

    const held = yield* sql<{ facts: string; notes: string }>`
      SELECT
        (SELECT count(*) FROM fact WHERE space_id = ${spaceId}) AS facts,
        (SELECT count(*) FROM note WHERE space_id = ${spaceId}) AS notes
    `;
    const facts = Number(held[0]?.facts ?? 0);
    const notes = Number(held[0]?.notes ?? 0);

    if (facts > 0 || notes > 0) {
      return yield* Effect.fail(
        new Error(
          `space "${spaceId}" still holds ${facts} fact(s) and ${notes} note(s). ` +
            `Delete them with the forget tool first — dropping a space must never destroy memories.`,
        ),
      );
    }

    const dropped = yield* sql`DELETE FROM space WHERE id = ${spaceId} RETURNING id`;
    if (dropped.length === 0) {
      return yield* Effect.fail(new SpaceNotFound({ id: spaceId }));
    }
  });

export const requireSpace = (
  id: SpaceId,
): Effect.Effect<void, SqlError | SpaceNotFound, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`SELECT 1 FROM space WHERE id = ${id}`;
    if (rows.length === 0) {
      return yield* Effect.fail(new SpaceNotFound({ id }));
    }
  });
