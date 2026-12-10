import { Data } from "effect";
import type { TokenScope } from "../schema/token-scope.js";

/**
 * Transient: the operation may succeed if retried.
 *
 * NOT YET CONSTRUCTED. Spec section 8 specifies the retryable/fatal split, but no
 * retry policy exists in Stage 0 -- the stores surface raw `SqlError` from
 * @effect/sql, so nothing ever maps a connection failure onto this type and
 * `isRetryable` is never reached. Wiring it (map connection-class `SqlError` at
 * the `DatabaseLive` boundary, then aim `Effect.retry` at this tag) is Stage 1
 * work. Kept rather than deleted because spec section 8 names its trigger.
 */
export class DatabaseUnavailable extends Data.TaggedError("DatabaseUnavailable")<{
  readonly cause: unknown;
}> {
  override get message(): string {
    return "database unavailable";
  }
}

/** No matching space and no `default_space`. lontar refuses to guess. */
export class SpaceNotConfigured extends Data.TaggedError("SpaceNotConfigured")<{
  readonly cwd: string;
}> {
  override get message(): string {
    return `no space configured for ${this.cwd} and no default_space set`;
  }
}

/**
 * The spaces config file could not be read. Its own error, not a
 * `SpaceNotConfigured`: that one's message appends "and no default_space set",
 * which blames a setting for a file that was never opened. `path` is the
 * operator's own `LONTAR_CONFIG_PATH`, never client input; the platform error's
 * text is deliberately not carried.
 */
export class SpaceConfigUnreadable extends Data.TaggedError("SpaceConfigUnreadable")<{
  readonly path: string;
  readonly reason: "not-found" | "permission-denied" | "unreadable";
}> {
  override get message(): string {
    switch (this.reason) {
      case "not-found":
        return `the spaces config file ${this.path} does not exist`;
      case "permission-denied":
        return `the spaces config file ${this.path} exists, but this process may not read it`;
      case "unreadable":
        return `the spaces config file ${this.path} could not be read`;
    }
  }
}

/**
 * Two spaces claim a directory at the same depth, and lontar refuses to guess:
 * the loser's memories would vanish and the winner would absorb every write.
 * Carries the two space ids, never the directory — over HTTP that is the
 * client's workspace path, which no log may carry.
 */
export class WorkspaceAmbiguous extends Data.TaggedError("WorkspaceAmbiguous")<{
  readonly first: string;
  readonly second: string;
}> {
  override get message(): string {
    return `spaces "${this.first}" and "${this.second}" claim this directory equally; make one path in the config more specific`;
  }
}

export class FactNotFound extends Data.TaggedError("FactNotFound")<{
  readonly id: string;
}> {
  override get message(): string {
    return `no fact with id ${this.id}`;
  }
}

/**
 * The revision target has already been retired. Distinct from `FactNotFound`:
 * the fact exists and is readable, it is simply no longer the row a revision may
 * act on. Reporting it as "not found" would send the model hunting for a
 * different id instead of re-reading current state.
 */
export class FactAlreadyRetired extends Data.TaggedError("FactAlreadyRetired")<{
  readonly id: string;
  readonly retiredBy: "ended" | "corrected";
}> {
  override get message(): string {
    return `fact ${this.id} was already ${this.retiredBy}; re-read current state before revising`;
  }
}

/**
 * NEVER CONSTRUCTED, and correctly so -- recorded here because dead code without
 * a reason reads as an oversight. The `FOR UPDATE` lookup in `reviseFact` is
 * scoped to the write space, which pre-empts "cross-space"; `fact_no_self_replace`
 * and `fact_supersedes_same_space` back-stop the other two in the schema. The
 * plan's self-review ruled this deliberate. Do not delete it to chase coverage.
 */
export class SupersedeTargetInvalid extends Data.TaggedError("SupersedeTargetInvalid")<{
  readonly id: string;
  readonly reason: "unknown" | "self-reference" | "cross-space";
}> {
  override get message(): string {
    return `cannot supersede ${this.id}: ${this.reason}`;
  }
}

export class InvalidTemporalRange extends Data.TaggedError("InvalidTemporalRange")<{
  readonly validFrom: string;
  readonly validTo: string;
}> {
  override get message(): string {
    return `valid_to ${this.validTo} precedes valid_from ${this.validFrom}`;
  }
}

/**
 * `--limit 0` is a legitimate "show nothing" request (RecallOptions.limit's own
 * contract), so this is strictly about the sign, not about zero.
 */
export class InvalidRecallLimit extends Data.TaggedError("InvalidRecallLimit")<{
  readonly limit: number;
}> {
  override get message(): string {
    return `limit must be 0 or greater, got ${this.limit}`;
  }
}

/**
 * The `Lontar-Workspace` header cannot name a directory. Refused rather than
 * treated as absent: absent means `default_space`, and quietly filing a work
 * repository's memories there is the leak spaces exist to prevent (spec
 * decision 10). The message never repeats the header's value: it is a
 * workspace path, which no log may carry, and a message that never holds one
 * cannot leak one.
 */
export class WorkspaceHeaderInvalid extends Data.TaggedError("WorkspaceHeaderInvalid")<{
  readonly reason: "unexpanded-variable" | "not-absolute" | "not-normalized" | "duplicated";
}> {
  override get message(): string {
    switch (this.reason) {
      case "unexpanded-variable":
        return "the Lontar-Workspace header still holds an unexpanded ${…} variable, so no space can be chosen";
      case "not-absolute":
        return "the Lontar-Workspace header is not an absolute path, so no space can be chosen";
      case "not-normalized":
        return "the Lontar-Workspace header has '.', '..' or '//' segments, so no space can be chosen";
      case "duplicated":
        return "the Lontar-Workspace header was sent more than once, so no space can be chosen";
    }
  }
}

/**
 * A live token already carries this name. Rotation is revoke, then create: a
 * second live token under one name would make `source` ambiguous between them.
 */
export class TokenNameTaken extends Data.TaggedError("TokenNameTaken")<{
  readonly name: string;
}> {
  override get message(): string {
    return `a live token named "${this.name}" already exists; revoke it before creating another`;
  }
}

/**
 * A tool call the token's scope does not reach. The text names only the tool
 * and the two levels — no fact id, argument or token name — because over HTTP
 * it reaches a third-party client.
 */
export class ScopeInsufficient extends Data.TaggedError("ScopeInsufficient")<{
  readonly tool: string;
  readonly has: TokenScope;
  readonly needs: TokenScope;
}> {
  override get message(): string {
    return `This token's scope (${this.has}) does not allow ${this.tool}, which needs ${this.needs}; nothing was done. Ask the user to do this from a client whose token has ${this.needs} scope.`;
  }
}

/**
 * No `space` row carries this id. `export` and `forget-space` refuse it rather
 * than succeed on nothing: a misspelled id must not read as a backup taken or a
 * space dropped.
 */
export class SpaceNotFound extends Data.TaggedError("SpaceNotFound")<{
  readonly id: string;
}> {
  override get message(): string {
    return `no space "${this.id}" exists; nothing was done`;
  }
}

/**
 * Retryable and fatal are separate TYPES, not a boolean field, so `Effect.retry`
 * can be aimed at one branch and let the other fail fast.
 */
export type RetryableError = DatabaseUnavailable;

export type FatalError =
  | SpaceNotConfigured
  | SpaceConfigUnreadable
  | WorkspaceAmbiguous
  | SpaceNotFound
  | FactNotFound
  | FactAlreadyRetired
  | SupersedeTargetInvalid
  | InvalidTemporalRange
  | TokenNameTaken
  | ScopeInsufficient
  | WorkspaceHeaderInvalid;

export type AppError = RetryableError | FatalError;

export const isRetryable = (error: AppError): error is RetryableError =>
  error._tag === "DatabaseUnavailable";
