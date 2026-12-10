import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { SqlClient } from "@effect/sql";
import { Cause, Either, Exit, Option, Runtime } from "effect";
import type {
  SpaceNotConfigured,
  WorkspaceAmbiguous,
  WorkspaceHeaderInvalid,
} from "../errors/app-error.js";
import { ScopeInsufficient } from "../errors/app-error.js";
import type { TokenName } from "../schema/ids.js";
import type { SpaceScope } from "../schema/space-scope.js";
import { scopeAllows } from "../schema/token-scope.js";
import type { TokenScope } from "../schema/token-scope.js";
import { describeError } from "./describe-error.js";
import { type FailureFields, failureFields, type OperatorLog } from "./operator-log.js";
import { READING_RULE } from "./reading-rule.js";
import { sessionProject } from "./session-start.js";
import { TOOL_DEFINITIONS } from "./tools.js";
import { clientToolUseId } from "./tool-use-id.js";
import { WORK_RULE } from "./work-rule.js";

/**
 * Returned on `initialize`. claude.ai has no SessionStart hook, so this is the
 * only thing prompting it to recall (spec §1); the rules follow hosted §5.6. The
 * reading rule and the subject rule come from the project-tagged recall spec §4.1,
 * the work rule from the memory-organization spec §7.3.
 */
export const SERVER_INSTRUCTIONS = [
  "lontar is the user's long-term memory.",
  "Before answering a question about the user's projects, preferences, decisions or setup, call recall_facts unless its facts are already in your context, and search_notes for past episodes.",
  READING_RULE,
  "When the user makes a decision or states a preference worth keeping, save it with remember_fact: one claim per fact, after checking recall_facts so it is not recorded twice.",
  "Set its subject to the name of the project that owns the decision, or me for a fact about the user that belongs to no project; never a topic name.",
  "When a recorded fact changes, use revise_fact: reason 'ended' when the world moved on, 'corrected' when it was never true; ask the user when unsure which.",
  WORK_RULE,
  "Never store secrets. Never mention or choose a memory space.",
].join(" ");

/** The space a request may act in, or why none could be chosen. */
export type RequestScope = Either.Either<
  SpaceScope,
  SpaceNotConfigured | WorkspaceAmbiguous | WorkspaceHeaderInvalid
>;

export interface ServerOptions {
  /**
   * Written as `source` on every write: the token's name over HTTP, a constant
   * over stdio. Branded, so a raw header value cannot be passed by accident.
   */
  readonly source: TokenName;
  /** Correlates the model-visible defect message with the operator's log line. */
  readonly requestId: () => string;
  readonly log: OperatorLog;
  /** Logged on every failure line. Branded for the same reason as `source`. */
  readonly tokenName?: TokenName | undefined;
  /**
   * The scope every call is checked against: the stored level over HTTP, `full`
   * over stdio. Required with no default, so a composition root that forgets it
   * fails typecheck rather than granting a level (spec §5.2).
   */
  readonly tokenScope: TokenScope;
}

/** A tool result that reports failure to the model: text plus MCP `isError`. */
const toolError = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true,
});

export const makeServer = (
  scope: RequestScope,
  runtime: Runtime.Runtime<SqlClient.SqlClient>,
  options: ServerOptions,
  // Deviation from the brief (behavior-preserving fix, not D-numbered in the
  // plan): the SDK's `Server` (low-level API) is marked @deprecated in favor
  // of `McpServer`, but `McpServer.tool()`'s registration is Zod-only — this
  // codebase's wire schemas are effect/Schema (see TOOL_DEFINITIONS), so the
  // low-level `Server` is the deliberate, documented choice, not an oversight.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
): Server => {
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const server = new Server(
    { name: "lontar", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    // A courtesy so a well-behaved client never offers the model a tool it
    // cannot use; the call-time check is the guard.
    tools: TOOL_DEFINITIONS.filter((tool) => scopeAllows(options.tokenScope, tool.requires)).map(
      (tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      }),
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // Logs this call's failure in the one allowlisted shape, and returns its id
    // so the text the model sees can name it. Defined before the first refusal:
    // an unknown tool is the probe traffic a public endpoint most needs to see.
    const logFailure = (failure: FailureFields): string => {
      const requestId = options.requestId();
      options.log({
        event: "tool_failed",
        requestId,
        tokenName: options.tokenName,
        tool: request.params.name,
        ...failure,
      });
      return requestId;
    };

    const definition = TOOL_DEFINITIONS.find((t) => t.name === request.params.name);
    if (definition === undefined) {
      logFailure({ errorTag: "UnknownTool" });
      return toolError(`Unknown tool: ${request.params.name}`);
    }

    // The scope check sits after the unknown-tool check because it needs the
    // definition; before the workspace check so a refusal never depends on
    // which header was sent; and before `definition.handle`, so a refused call
    // writes nothing and records no usage_event.
    if (!scopeAllows(options.tokenScope, definition.requires)) {
      const refusal = new ScopeInsufficient({
        tool: definition.name,
        has: options.tokenScope,
        needs: definition.requires,
      });
      const requestId = logFailure({ errorTag: refusal._tag });
      return toolError(`${describeError(refusal)} (request ${requestId})`);
    }

    // No space could be chosen for this request: a refused workspace header, or
    // two spaces tied for it. Refusing beats guessing — a guessed space files
    // memories behind the wrong wall. The model is told why and which request to
    // quote; the log gets a tag.
    if (Either.isLeft(scope)) {
      const requestId = logFailure({ errorTag: scope.left._tag });
      return toolError(`${describeError(scope.left)} (request ${requestId})`);
    }

    // Stage 0 deviation D8: a failure here is a TOOL error. Letting it throw would
    // surface as MCP -32603 "Internal error", a protocol-level failure that
    // tells the model nothing it can act on.
    //
    // `runPromiseExit`, not `runPromise` piped through `Effect.catchAll`:
    // catchAll covers only the TYPED error channel, so a DEFECT — a throw
    // inside an `Effect.gen` body, which is exactly what a `decodeUnknownSync`
    // produces — would reject the promise and escape as -32603 anyway. Taking
    // the Exit makes D8 structural instead of a standing audit of every call
    // site in the service layer.
    const project = sessionProject(request.params._meta);
    const toolUseId = clientToolUseId(request.params._meta);
    const call = {
      sessionStart: request.params._meta?.["lontar/sessionStart"] === true,
      ...(project === undefined ? {} : { project }),
      ...(toolUseId === undefined ? {} : { toolUseId }),
    };
    const exit = await Runtime.runPromiseExit(runtime)(
      definition.handle(scope.right, request.params.arguments ?? {}, options.source, call),
    );

    if (Exit.isSuccess(exit)) {
      return { content: [{ type: "text" as const, text: exit.value }] };
    }

    // The operator gets the allowlisted line — tag, SQLSTATE, constraint — and
    // never `Cause.pretty`, which quotes arguments and Postgres messages (spec
    // §6). A defect reaches the model only as an id the operator can find.
    const requestId = logFailure(failureFields(exit.cause));

    const failure = Cause.failureOption(exit.cause);
    const text = Option.isSome(failure)
      ? describeError(failure.value)
      : `Unexpected error (request ${requestId})`;

    return toolError(text);
  });

  return server;
};
