import { SqlClient } from "@effect/sql";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE space (
      id          text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
      label       text NOT NULL,
      created_at  timestamptz NOT NULL DEFAULT now()
    )
  `;

  yield* sql`
    CREATE TABLE fact (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      space_id        text NOT NULL REFERENCES space(id),
      statement       text NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 500),
      subject         text,
      valid_from      timestamptz NOT NULL,
      valid_to        timestamptz,
      recorded_at     timestamptz NOT NULL DEFAULT now(),
      invalidated_at  timestamptz,
      supersedes      uuid,
      source          text NOT NULL,
      source_ref      text,
      CONSTRAINT fact_valid_range     CHECK (valid_to IS NULL OR valid_to >= valid_from),
      CONSTRAINT fact_no_self_replace CHECK (supersedes IS NULL OR supersedes <> id),
      CONSTRAINT fact_space_unique    UNIQUE (id, space_id),
      CONSTRAINT fact_supersedes_same_space
        FOREIGN KEY (supersedes, space_id) REFERENCES fact (id, space_id)
    )
  `;

  yield* sql`
    CREATE TABLE note (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      space_id      text NOT NULL REFERENCES space(id),
      title         text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
      body          text NOT NULL CHECK (char_length(body) <= 100000),
      occurred_at   timestamptz NOT NULL,
      recorded_at   timestamptz NOT NULL DEFAULT now(),
      superseded_by uuid,
      source        text NOT NULL,
      source_ref    text,
      search        tsvector GENERATED ALWAYS AS
                      (to_tsvector('english', title || ' ' || body)) STORED,
      CONSTRAINT note_space_unique UNIQUE (id, space_id),
      CONSTRAINT note_superseded_same_space
        FOREIGN KEY (superseded_by, space_id) REFERENCES note (id, space_id)
    )
  `;

  yield* sql`
    CREATE TABLE usage_event (
      id            bigserial PRIMARY KEY,
      space_id      text NOT NULL REFERENCES space(id) ON DELETE CASCADE,
      occurred_at   timestamptz NOT NULL DEFAULT now(),
      tool          text NOT NULL,
      result_count  integer NOT NULL,
      duration_ms   integer NOT NULL,
      cap_tripped   boolean NOT NULL DEFAULT false
    )
  `;

  yield* sql`CREATE INDEX usage_event_time ON usage_event (occurred_at DESC)`;
  yield* sql`CREATE INDEX note_search_idx  ON note USING GIN (search)`;
  yield* sql`CREATE INDEX note_space_time  ON note (space_id, occurred_at DESC)`;
  yield* sql`CREATE INDEX fact_space_idx   ON fact (space_id)`;
  yield* sql`
    CREATE INDEX fact_current_idx ON fact (space_id, subject)
    WHERE invalidated_at IS NULL AND valid_to IS NULL
  `;
});
