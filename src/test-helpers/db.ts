import { SqlClient } from "@effect/sql";
import { Effect, Schedule } from "effect";
import { TestDatabaseLive } from "../layers/database.js";

/**
 * Order matters only for readability — TRUNCATE ... CASCADE handles the
 * usage_event foreign key. `RESTART IDENTITY` resets usage_event's bigserial so
 * ids do not drift between suites.
 */
export const truncateAll = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`TRUNCATE fact, note, usage_event, space, access_token RESTART IDENTITY CASCADE`;
});

/**
 * Fakes are provided as Layers, never via vi.mock (spec section 10).
 * Left un-annotated on purpose: the layer's type comes from the library, and
 * hand-writing it here would either drift or fail to typecheck.
 */
export const TestDbLayer = TestDatabaseLive;

/** Run a program against lontar_test with a clean slate. */
export const runDb = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(
    Effect.provide(Effect.zipRight(truncateAll, program), TestDbLayer) as Effect.Effect<A, E>,
  );

const POLL_INTERVAL = "20 millis";
const POLL_BUDGET = "2 seconds";

/**
 * Wait until Postgres reports a query whose text starts with `prefix` is
 * actively running. A ManagedRuntime builds its pool on first use, so a test
 * that fires a hold and then probes blind can have the probe win the first
 * checkout before the hold ever gets one — the saturated pool is never created
 * and the probe answers successfully. The guard polls pg_stat_activity with the
 * repeat-until idiom established in fact-revise.integration.test.ts: all
 * attempts share one provided pool, and the query is datname-scoped so CI's
 * superuser role cannot have the guard satisfied by another database's
 * same-text query. A hold that never started fails loudly: the premise is
 * broken, not the clock. Only the timeout is renamed; a database error
 * surfaces as itself.
 */
export const waitUntilActive = (prefix: string): Promise<void> =>
  Effect.runPromise(
    Effect.provide(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND query LIKE ${prefix} || '%'
            AND state = 'active' AND pid <> pg_backend_pid()
        `,
      ).pipe(
        Effect.repeat({
          until: (rows) => (rows[0]?.n ?? 0) > 0,
          schedule: Schedule.spaced(POLL_INTERVAL),
        }),
      ),
      TestDbLayer,
    ).pipe(
      Effect.timeout(POLL_BUDGET),
      Effect.map(() => undefined),
      Effect.catchTag("TimeoutException", () =>
        Effect.fail(new Error(`no active query starting with ${JSON.stringify(prefix)}`)),
      ),
    ),
  );
