import { type SqlClient } from "@effect/sql";
import { Effect, JSONSchema, Schema } from "effect";
import type { SpaceScope } from "../schema/space-scope.js";
import type { TokenScope } from "../schema/token-scope.js";
import {
  ForgetInputSchema,
  RecallFactsInputSchema,
  RememberFactInputSchema,
  RememberNoteInputSchema,
  ReviseFactInputSchema,
  SearchNotesInputSchema,
} from "../schema/tools.js";
import { FactId, NoteId } from "../schema/ids.js";
import type { FactRow } from "../services/fact-store.js";
import { forgetFact, recallFacts, rememberFact, reviseFact } from "../services/fact-store.js";
import type { NoteRow } from "../services/note-store.js";
import { forgetNote, rememberNote, searchNotes } from "../services/note-store.js";
import { withUsage } from "../services/usage-log.js";
import { renderFactLine } from "../domain/fact-line.js";
import { READING_RULE } from "./reading-rule.js";
import {
  readProjectSessionStart,
  renderProjectSessionStart,
  renderSessionStart,
} from "./session-start.js";

export interface WireSchema {
  readonly type: "object";
  readonly properties?: Record<string, unknown>;
  // Mutable to match effect's own JSONSchema.make output type (`Array<string>`,
  // not readonly) — the test asserts set equality via .sort(), which readonly
  // would reject at compile time despite the runtime array being ordinary.
  readonly required?: string[];
  readonly additionalProperties?: boolean;
}

/** Per-call context the transport supplies beside the arguments. */
export interface ToolCall {
  /** Read from `_meta["lontar/sessionStart"]`, which the HTTP SessionStart hook sends (spec §4). */
  readonly sessionStart: boolean;
  /**
   * The project the client says it is working in, read from
   * `_meta["lontar/project"]`. It narrows only a plain session-start recall.
   */
  readonly project?: string;
  /**
   * The client's tool-use id, read from `_meta["claudecode/toolUseId"]` by
   * `clientToolUseId`. `remember_fact`, `remember_note` and `revise_fact` write
   * it as `source_ref`; it is client-supplied, so it is never logged.
   */
  readonly toolUseId?: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: WireSchema;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
  };
  /**
   * Required so a new tool that does not declare its level fails `pnpm
   * typecheck` — nobody has to remember to protect it (spec §3).
   */
  readonly requires: TokenScope;
  readonly handle: (
    scope: SpaceScope,
    args: unknown,
    source: string,
    call?: ToolCall,
  ) => Effect.Effect<string, unknown, SqlClient.SqlClient>;
}

/**
 * Strip `$schema`. The remainder is `{type, properties, required,
 * additionalProperties}` — MCP's shape plus the strictness flag effect emits by
 * default (`JSONSchema.make`'s `additionalPropertiesStrategy` defaults to
 * "strict", so every tool advertises `additionalProperties: false`). It is NOT
 * just the three fields `WireSchema` declares, and the cast below erases the
 * difference: rebuilding `inputSchema` from the declared fields alone would
 * silently drop schema strictness with no type error.
 */
const wire = <A, I, R>(schema: Schema.Schema<A, I, R>): WireSchema => {
  const { $schema: _ignored, ...rest } = JSONSchema.make(schema);
  return rest as unknown as WireSchema;
};

export const renderFacts = (facts: readonly FactRow[], warning: string | null): string => {
  if (facts.length === 0) {
    return "No facts recorded for this space.";
  }
  // The warning goes before the facts, so that a client that shows only the
  // start of a long result still shows it.
  const notice = warning === null ? [] : [`⚠ ${warning}`];

  return [READING_RULE, ...notice, ...facts.map(renderFactLine)].join("\n");
};

export const renderNotes = (notes: readonly NoteRow[], totalMatches: number): string => {
  if (notes.length === 0) {
    return "No notes matched.";
  }
  const body = notes
    // source_ref is left to lontar export, as in renderFactLine.
    .map(
      (n) =>
        `## ${n.title}\n(id=${n.id}, occurred=${n.occurredAt.toISOString()}, source=${n.source})\n\n${n.body}`,
    )
    .join("\n\n---\n\n");
  const more = totalMatches - notes.length;
  if (more === 0) {
    return body;
  }
  const footer =
    more === 1
      ? "1 more note matched; raise limit to see it"
      : `${more} more notes matched; raise limit to see them`;
  return `${body}\n\n---\n\n${footer}`;
};

const decode = <A, I>(schema: Schema.Schema<A, I>, args: unknown) =>
  Schema.decodeUnknown(schema)(args);

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "remember_fact",
    description:
      "Record one durable fact about the user. Inserts only — use revise_fact to retire an existing fact.",
    inputSchema: wire(RememberFactInputSchema),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    requires: "write",
    handle: (scope, args, source, call) =>
      Effect.gen(function* () {
        const input = yield* decode(RememberFactInputSchema, args);
        const id = yield* rememberFact(scope, {
          statement: input.statement,
          subject: input.subject,
          validFrom: input.valid_from,
          source,
          sourceRef: call?.toolUseId,
        });
        return `Remembered fact ${id}.`;
      }),
  },
  {
    name: "remember_note",
    description: "Record an episodic note — what happened and why — with a markdown body.",
    inputSchema: wire(RememberNoteInputSchema),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    requires: "write",
    handle: (scope, args, source, call) =>
      Effect.gen(function* () {
        const input = yield* decode(RememberNoteInputSchema, args);
        const id = yield* rememberNote(scope, {
          title: input.title,
          body: input.body,
          occurredAt: input.occurred_at,
          source,
          sourceRef: call?.toolUseId,
        });
        return `Remembered note ${id}.`;
      }),
  },
  {
    name: "recall_facts",
    description:
      "Return the user's current facts. Supply as_of to ask what was true at a time, as_believed to ask what was believed then, or both for the full bi-temporal query: what was believed at as_believed about the world at as_of.",
    inputSchema: wire(RecallFactsInputSchema),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    requires: "write",
    handle: (scope, args, _source, call) =>
      Effect.gen(function* () {
        const input = yield* decode(RecallFactsInputSchema, args);
        const read = recallFacts(scope, {
          subject: input.subject,
          asOf: input.as_of,
          asBelieved: input.as_believed,
        });
        // The SessionStart hook's recall skips withUsage, so usage_event keeps
        // the meaning it has always had: the hook's recall was never counted.
        if (call?.sessionStart === true) {
          // The project filter applies only to a plain call: one that already
          // narrows by subject or time asked for exactly what it names.
          const plain =
            input.subject === undefined &&
            input.as_of === undefined &&
            input.as_believed === undefined;
          if (call.project !== undefined && plain) {
            return renderProjectSessionStart(yield* readProjectSessionStart(scope, call.project));
          }
          return renderSessionStart(yield* read);
        }
        const result = yield* withUsage(scope, "recall_facts", read, {
          count: (r) => r.facts.length,
          capTripped: (r) => r.capTripped,
        });
        return renderFacts(result.facts, result.warning);
      }),
  },
  {
    name: "search_notes",
    description:
      "Full-text search over episodic notes. A note matches if it contains any query word; notes with the most query words come first.",
    inputSchema: wire(SearchNotesInputSchema),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    requires: "write",
    handle: (scope, args) =>
      Effect.gen(function* () {
        const input = yield* decode(SearchNotesInputSchema, args);
        const result = yield* withUsage(
          scope,
          "search_notes",
          searchNotes(scope, { query: input.query, limit: input.limit, asOf: input.as_of }),
          // Always false, deliberately. `cap_tripped` feeds the Stage 3 decision
          // "has the dump-all model been outgrown", and notes were never
          // dump-all: search_notes is ranked and explicitly limited, with `limit`
          // a caller-supplied paging parameter the wire bounds to 1..100.
          // Reporting a paging limit as a cap trip would corrupt that signal.
          { count: (r) => r.rows.length, capTripped: () => false },
        );
        return renderNotes(result.rows, result.totalMatches);
      }),
  },
  {
    name: "revise_fact",
    description:
      "Retire a fact. Use reason='ended' when the world changed, reason='corrected' when the fact was never true.",
    inputSchema: wire(ReviseFactInputSchema),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    requires: "write",
    handle: (scope, args, source, call) =>
      Effect.gen(function* () {
        const input = yield* decode(ReviseFactInputSchema, args);
        const replacement = yield* reviseFact(scope, {
          id: input.id,
          reason: input.reason,
          at: input.at,
          replacement: input.replacement,
          source,
          // The successor records the revising call, not the original's.
          sourceRef: call?.toolUseId,
        });
        return replacement === null
          ? `Retired fact ${input.id} (${input.reason}).`
          : `Retired fact ${input.id} (${input.reason}); successor is ${replacement}.`;
      }),
  },
  {
    name: "forget",
    description: "Permanently delete a fact or note by id. Deleting an absent id succeeds.",
    inputSchema: wire(ForgetInputSchema),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    requires: "full",
    handle: (scope, args) =>
      Effect.gen(function* () {
        const input = yield* decode(ForgetInputSchema, args);
        // Effect-returning decode, never decodeUnknownSync: a throw inside
        // Effect.gen is a defect that mcp/server.ts's catchAll cannot see (D8).
        // The wire schema has already proved the UUID shape, so this only
        // attaches the brand `kind` selects.
        const deleted =
          input.kind === "fact"
            ? yield* forgetFact(scope, yield* decode(FactId, input.id))
            : yield* forgetNote(scope, yield* decode(NoteId, input.id));

        // Spec section 8 keeps an absent id a SUCCESS, so this is not an error —
        // but it must not claim a deletion that did not happen. Read widening
        // renders ids from spaces this scope cannot write to, and forget is the
        // one irreversible tool: a false "Forgot ..." tells the user their data
        // is gone while it is still on disk.
        return deleted
          ? `Forgot ${input.kind} ${input.id}.`
          : `No ${input.kind} with id ${input.id} in this space; nothing was deleted.`;
      }),
  },
];
