import { DateTime, Option, ParseResult, Schema } from "effect";
import { FactId } from "./ids.js";

/** The SHAPE of an ISO-8601 instant. Says nothing about whether it is a real one. */
const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * A flat ISO-8601 string rather than Schema.DateTimeUtc: the latter emits a
 * $defs/$ref pair that some MCP clients will not resolve inside a tool schema.
 * `JSONSchema.make` reads the ENCODED side, so the wire still advertises a
 * plain `{type: "string", pattern}` — the transform is invisible to the client.
 *
 * Decoding to DateTime.Utc here rather than in mcp/tools.ts is deviation D8's
 * requirement, not a convenience: the pattern alone admits
 * "2026-13-45T99:99:99Z", and parsing that downstream with
 * `DateTime.unsafeMake` throws an IllegalArgumentException inside an
 * `Effect.gen` body — an uncatchable DEFECT that slips past
 * mcp/server.ts's `Effect.catchAll` and surfaces as MCP -32603 Internal error.
 * As a decode failure it is an ordinary ParseError, i.e. a clean tool error.
 */
const Timestamp = Schema.transformOrFail(
  Schema.String.pipe(Schema.pattern(ISO_SHAPE)),
  Schema.DateTimeUtcFromSelf,
  {
    strict: true,
    decode: (value, _options, ast) =>
      Option.match(DateTime.make(value), {
        onNone: () =>
          ParseResult.fail(new ParseResult.Type(ast, value, "not a real calendar instant")),
        onSome: ParseResult.succeed,
      }),
    encode: (value) => ParseResult.succeed(DateTime.formatIso(value)),
  },
).annotations({
  title: "Timestamp",
  description: "ISO-8601 timestamp, for example 2026-03-01T00:00:00Z.",
});

const ID_ANNOTATIONS = {
  title: "Id",
  description: "The id returned by recall_facts or search_notes.",
} as const;

/**
 * revise_fact's id is unambiguously a FACT id, so the wire reuses the
 * already-validating branded schema from schema/ids.ts directly and the handler
 * needs no conversion at all. The predecessor pattern `^[0-9a-fA-F-]{36}$`
 * accepted any 36 characters of hex-and-hyphen, so a malformed id passed the
 * wire decode and then threw out of `Schema.decodeUnknownSync(FactId)` in the
 * handler — the same uncatchable-defect path as an unparseable timestamp.
 *
 * `title`/`description` are re-annotated over the branded schema's own so the
 * wire carries reader-facing wording rather than the internal type name (D9).
 */
const WireFactId = FactId.annotations(ID_ANNOTATIONS);

/**
 * forget's id is a fact id or a note id depending on `kind`, and a union of two
 * structs would emit `anyOf` rather than the flat object MCP expects. The wire
 * therefore validates the UUID shape — the whole of what FactId/NoteId enforce
 * beyond their brand — and the handler brands it against `kind`.
 */
const WireAnyId = Schema.UUID.annotations(ID_ANNOTATIONS);

export const RememberFactInputSchema = Schema.Struct({
  statement: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(500)).annotations({
    title: "Statement",
    description: "One short, self-contained claim. Prefer a single sentence.",
  }),
  subject: Schema.optional(
    Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120)).annotations({
      title: "Subject",
      description:
        "The name of the project that owns the decision (its main checkout's directory name), or 'me' for a fact about the user that belongs to no project. Never a topic name.",
    }),
  ),
  valid_from: Schema.optional(
    Timestamp.annotations({
      title: "Valid from",
      description:
        "When the claim STARTED being true in the world. Defaults to now. Set this when recording something that became true earlier.",
    }),
  ),
});

export const RememberNoteInputSchema = Schema.Struct({
  title: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(200)).annotations({
    title: "Title",
    description: "Short headline for the note.",
  }),
  body: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(100_000)).annotations({
    title: "Body",
    description: "Markdown body describing what happened and why.",
  }),
  occurred_at: Schema.optional(
    Timestamp.annotations({
      title: "Occurred at",
      description: "When the event happened. Defaults to now.",
    }),
  ),
});

export const RecallFactsInputSchema = Schema.Struct({
  subject: Schema.optional(
    Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120)).annotations({
      title: "Subject",
      description: "Restrict to facts carrying this subject.",
    }),
  ),
  as_of: Schema.optional(
    Timestamp.annotations({
      title: "As of",
      description: "Ask what was TRUE IN THE WORLD at this time.",
    }),
  ),
  as_believed: Schema.optional(
    Timestamp.annotations({
      title: "As believed",
      description:
        "Ask what was BELIEVED at this time, including facts since corrected. Use this to audit whether memory was wrong.",
    }),
  ),
});

export const SearchNotesInputSchema = Schema.Struct({
  query: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(500)).annotations({
    title: "Query",
    description: "Search words. A note matches if it contains any of them.",
  }),
  limit: Schema.optional(
    Schema.Number.pipe(Schema.int(), Schema.between(1, 100)).annotations({
      title: "Limit",
      description: "Maximum notes to return. Defaults to 5.",
    }),
  ),
  as_of: Schema.optional(
    Timestamp.annotations({
      title: "As of",
      description: "Only notes that occurred at or before this time.",
    }),
  ),
});

export const ReviseFactInputSchema = Schema.Struct({
  id: WireFactId,
  reason: Schema.Literal("corrected", "ended").annotations({
    title: "Reason",
    description:
      "'ended' — the fact WAS true and the world moved on. 'corrected' — the fact was NEVER true and we were wrong.",
  }),
  at: Schema.optional(
    Timestamp.annotations({
      title: "At",
      description: "When the ending or the correction takes effect. Defaults to now.",
    }),
  ),
  replacement: Schema.optional(
    Schema.String.pipe(Schema.minLength(1), Schema.maxLength(500)).annotations({
      title: "Replacement",
      description: "Optional successor statement, inserted in the same transaction.",
    }),
  ),
});

export const ForgetInputSchema = Schema.Struct({
  kind: Schema.Literal("fact", "note").annotations({
    title: "Kind",
    description: "Which store the id belongs to.",
  }),
  id: WireAnyId,
});
