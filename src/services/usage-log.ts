import { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Duration, Effect } from "effect";
import type { SpaceScope } from "../schema/space-scope.js";
import { writeSpace } from "../schema/space-scope.js";

/** Only reads need instrumenting; writes are countable from recorded_at. */
export type ReadTool = "recall_facts" | "search_notes";

export interface UsageEvent {
  readonly tool: ReadTool;
  readonly resultCount: number;
  readonly durationMs: number;
  readonly capTripped: boolean;
}

export const recordUsage = (
  scope: SpaceScope,
  event: UsageEvent,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO usage_event (space_id, tool, result_count, duration_ms, cap_tripped)
      VALUES (
        ${writeSpace(scope)},
        ${event.tool},
        ${event.resultCount},
        ${event.durationMs},
        ${event.capTripped}
      )
    `;
  });

/**
 * Wrap a read so it is timed and counted. Telemetry is written only on success:
 * a failed read returned nothing, and counting it would inflate the Stage 0
 * checkpoint with reads that never answered anything.
 */
export const withUsage = <A, E, R>(
  scope: SpaceScope,
  tool: ReadTool,
  read: Effect.Effect<A, E, R>,
  describe: { count: (value: A) => number; capTripped: (value: A) => boolean },
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const [elapsed, value] = yield* Effect.timed(read);

    yield* recordUsage(scope, {
      tool,
      resultCount: describe.count(value),
      // duration_ms is an integer column; Duration.toMillis carries
      // sub-millisecond (nanosecond-resolution) precision that a raw insert
      // would reject.
      durationMs: Math.round(Duration.toMillis(elapsed)),
      capTripped: describe.capTripped(value),
    });

    return value;
  });
