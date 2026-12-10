import { SqlClient } from "@effect/sql";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The parser stores a path as one `file` token, so no search for a word inside
  // it can match. Indexing a second copy with `/` and `.` spaced out exposes
  // those words; keeping the original keeps exact paths and versions findable.
  // searchNotes splits its query the same way (`services/note-store.ts`).
  // Dropping the column also drops note_search_idx, and adding it back computes
  // every existing row.
  yield* sql`ALTER TABLE note DROP COLUMN search`;
  yield* sql`
    ALTER TABLE note ADD COLUMN search tsvector GENERATED ALWAYS AS (
      to_tsvector('english', title || ' ' || body)
      || to_tsvector('english', translate(title || ' ' || body, '/.', '  '))
    ) STORED
  `;
  yield* sql`CREATE INDEX note_search_idx ON note USING GIN (search)`;
});
