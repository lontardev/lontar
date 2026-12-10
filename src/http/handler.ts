import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SqlClient } from "@effect/sql";
import { type Duration, Effect, Either, Exit, Option, Runtime } from "effect";
import type { SpaceConfig } from "../config/spaces.js";
import { WorkspaceHeaderInvalid } from "../errors/app-error.js";
import {
  type FailureFields,
  failureFields,
  type OperatorLog,
  type OperatorLogFields,
} from "../mcp/operator-log.js";
import { makeServer, type RequestScope } from "../mcp/server.js";
import { resolveWorkspace } from "../services/space-resolver.js";
import { authenticate, type Principal } from "../services/token-store.js";
import { type BackupStatus, backupStatus } from "./health.js";

/**
 * Total budget for one `/healthz` probe — pool wait and query together. Under
 * the pool's own connect cap (`DB_CONNECT_TIMEOUT` in layers/database.ts; the
 * CONTRACT test in layers/database.integration.test.ts pins which is smaller)
 * so a saturated pool or a connection that stops answering reads "down" on the
 * probe's clock and with its own tag, never by waiting the driver out. A
 * refused connection needs no budget: it fails at once as a SqlError. This
 * module's half of deviation E29 of the personal-central-memory plan.
 */
export const HEALTH_PROBE_TIMEOUT: Duration.DurationInput = "3 seconds";

export interface HttpDeps {
  readonly runtime: Runtime.Runtime<SqlClient.SqlClient>;
  /** Loaded once at startup, in server mode. */
  readonly spaces: SpaceConfig;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly backupStampPath: string;
  /** How long the database probe may take before `/healthz` calls it down. */
  readonly healthProbeTimeout: Duration.DurationInput;
  readonly now: () => Date;
  readonly log: OperatorLog;
}

/**
 * The header that names the client's working directory. One definition, so the
 * handler's read, the Node wrapper's raw-header count and its span redaction
 * cannot drift apart.
 */
export const WORKSPACE_HEADER = "lontar-workspace";

/**
 * What the transport saw that a Web-standard `Request` cannot carry. Node joins a
 * repeated custom header with ", " before any `Request` exists, so a duplicated
 * `Lontar-Workspace` arrives as ONE value whose text can resolve to the first
 * value's space. The Node wrapper counts the raw header entries and passes the
 * count here; the handler refuses a count above one.
 *
 * Required, with no "trust the Request" default: a transport that cannot count
 * must say so by failing, not by silently passing a gate built to refuse.
 */
export interface TransportFacts {
  /** How many `Lontar-Workspace` header entries the wire carried. */
  readonly workspaceHeaderCount: number;
}

export const parseAllowedOrigins = (raw: string): ReadonlySet<string> =>
  new Set(
    raw
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ""),
  );

const empty = (status: number): Response => new Response(null, { status });

/**
 * Stateless, so `/mcp` has no stream to offer a GET and no session to DELETE.
 * Answered by the transport, a GET opened an SSE stream that the per-request
 * server closed at once, and the SDK client reconnected to it about once a
 * second for as long as it stayed connected; 405 is the transport spec's "no
 * stream here", and the client stops on it.
 */
const postOnly = (): Response => new Response(null, { status: 405, headers: { allow: "POST" } });

/**
 * One response for every rejected credential — missing, malformed, unknown or
 * revoked — so nothing about a token can be learned from the difference.
 */
const unauthorized = (): Response =>
  new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });

/**
 * `/mcp` for one authenticated request: a fresh server on a stateless transport.
 * Nothing is held between requests, so a restart drops nothing (spec §1).
 */
const handleMcpRequest = async (
  deps: HttpDeps,
  request: Request,
  principal: Principal,
  requestId: string,
  facts: TransportFacts,
): Promise<Response> => {
  // Refused before `resolveWorkspace` runs: the joined text it would see is
  // exactly what cannot be trusted to name one directory.
  const scope: RequestScope =
    facts.workspaceHeaderCount > 1
      ? Either.left(new WorkspaceHeaderInvalid({ reason: "duplicated" }))
      : resolveWorkspace(deps.spaces, request.headers.get(WORKSPACE_HEADER));
  const server = makeServer(scope, deps.runtime, {
    source: principal.name,
    requestId: () => requestId,
    log: deps.log,
    tokenName: principal.name,
    tokenScope: principal.scope,
  });
  // `sessionIdGenerator` is omitted rather than set to undefined: its absence
  // is what selects stateless mode, and exactOptionalPropertyTypes rejects an
  // explicit undefined. JSON responses, not SSE: every reply is one message.
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // Only POST reaches this point, and with JSON responses its body is
    // complete before handleRequest returns.
    await server.close();
  }
};

const isMissingFile = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/**
 * An absent stamp is a status to report, not an error to raise. Any other read
 * failure (EACCES, EISDIR) means the file is there and this process cannot read
 * it, which is "unreadable", not "missing": the backup may well have run.
 */
const readBackupStatus = (deps: HttpDeps): Promise<BackupStatus> =>
  readFile(deps.backupStampPath, "utf8").then(
    (stamp) => backupStatus(stamp, deps.now()),
    (error: unknown) => (isMissingFile(error) ? backupStatus(null, deps.now()) : "unreadable"),
  );

/** The health response, plus the tags of a database failure for the request line. */
const health = async (deps: HttpDeps): Promise<[Response, FailureFields]> => {
  // Bounded: the pool cap bounds only the checkout, so a query on a connection
  // that stops answering would never return, and a monitor that gets nothing
  // cannot tell "down" from "the probe itself died". TimeoutException reaches
  // the log through the same tags channel any other failure uses.
  const database = await Runtime.runPromiseExit(deps.runtime)(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT 1`).pipe(
      Effect.timeout(deps.healthProbeTimeout),
    ),
  );
  const backup = await readBackupStatus(deps);
  const databaseUp = Exit.isSuccess(database);
  return [
    Response.json(
      { database: databaseUp ? "ok" : "down", backup },
      { status: databaseUp && backup === "fresh" ? 200 : 503 },
    ),
    Exit.isFailure(database) ? failureFields(database.cause) : {},
  ];
};

type RequestExtras = FailureFields & Pick<OperatorLogFields, "tokenName">;

/**
 * The whole server, as one Web-standard function: `/mcp` and `/healthz`.
 * The Node wrapper (`serve.ts`) is a thin shell around it, and the tests drive
 * it directly. Every request it answers ends in exactly one `request` line (a
 * failed tool call writes its `tool_failed` line first); the wrapper writes that
 * line itself for a request that fails before reaching it.
 */
export const makeHandler =
  (deps: HttpDeps) =>
  async (request: Request, facts: TransportFacts): Promise<Response> => {
    const requestId = randomUUID();
    const started = performance.now();
    const origin = request.headers.get("origin") ?? undefined;
    const finish = (response: Response, extras: RequestExtras = {}): Response => {
      deps.log({
        event: "request",
        requestId,
        ...extras,
        status: response.status,
        durationMs: Math.round(performance.now() - started),
        origin,
      });
      return response;
    };

    try {
      const path = new URL(request.url).pathname;
      if (path === "/healthz") {
        return finish(...(await health(deps)));
      }
      if (path !== "/mcp") {
        return finish(empty(404));
      }

      // DNS-rebinding protection, which the MCP transport spec requires: a
      // browser attaches Origin to every cross-origin fetch and every POST, so
      // a page elsewhere cannot drive this endpoint; a server-side client sends
      // none and passes.
      if (origin !== undefined && !deps.allowedOrigins.has(origin)) {
        return finish(empty(403));
      }
      // Before the token check, so a refused method costs no database call.
      if (request.method !== "POST") {
        return finish(postOnly());
      }

      const auth = await Runtime.runPromiseExit(deps.runtime)(
        authenticate(request.headers.get("authorization")),
      );
      if (Exit.isFailure(auth)) {
        // The check itself failed: the database could not answer, or a stored
        // token name broke its invariant. 503, never 401: the HTTP SessionStart
        // hook (plan Task 13) shows a 401 as "token rejected", which would blame
        // a valid token.
        return finish(empty(503), failureFields(auth.cause));
      }
      if (Option.isNone(auth.value)) {
        return finish(unauthorized());
      }

      const principal = auth.value.value;
      return finish(await handleMcpRequest(deps, request, principal, requestId, facts), {
        tokenName: principal.name,
      });
    } catch (error) {
      // Answered here, not left to the Node wrapper, so even an unforeseen throw
      // ends in a line that names the request, and never in its message.
      return finish(empty(500), { errorTag: error instanceof Error ? error.name : "Thrown" });
    }
  };

/** The function `makeHandler` returns: what the Node wrapper is given to serve. */
export type HttpHandler = ReturnType<typeof makeHandler>;
