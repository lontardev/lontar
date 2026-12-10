import { Schema } from "effect";

/**
 * Mirrors the database CHECK on space.id exactly:
 *   CHECK (id ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$')
 * Keeping the two in sync means a malformed id fails at the edge with a readable
 * message rather than as a constraint violation three layers down.
 */
export const SpaceId = Schema.String.pipe(
  Schema.pattern(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
  Schema.brand("SpaceId"),
).annotations({ title: "SpaceId", description: "Lowercase kebab-case space identifier." });
export type SpaceId = typeof SpaceId.Type;

export const FactId = Schema.UUID.pipe(Schema.brand("FactId")).annotations({
  title: "FactId",
  description: "Identifier of a fact, as returned by recall_facts.",
});
export type FactId = typeof FactId.Type;

export const NoteId = Schema.UUID.pipe(Schema.brand("NoteId")).annotations({
  title: "NoteId",
  description: "Identifier of a note, as returned by search_notes.",
});
export type NoteId = typeof NoteId.Type;

/**
 * Names an access token, and through it a client: `claude-code`, `claude-ai`,
 * `hermes`. The name becomes `source` on every write the token makes, so it is
 * shown to the model in every recall and must stay a short, plain label.
 * Mirrors the CHECK on access_token.name.
 */
export const TokenName = Schema.String.pipe(
  Schema.pattern(/^[a-z0-9-]{1,64}$/),
  Schema.brand("TokenName"),
).annotations({
  title: "TokenName",
  description: "1–64 lowercase letters, digits or hyphens.",
});
export type TokenName = typeof TokenName.Type;
