import { SqlClient } from "@effect/sql";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Who retired a fact (token scopes spec §4.3): the retiring call's source,
  // one column per revise_fact reason, as valid_to and invalidated_at are one
  // per timeline. Each is written once, by the UPDATE that sets its timestamp.
  // Nullable with no default: a row retired before this migration never
  // recorded its actor, and guessing one would be a false record.
  yield* sql`ALTER TABLE fact ADD COLUMN ended_by text, ADD COLUMN corrected_by text`;
});
