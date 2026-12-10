import { randomUUID } from "node:crypto";
import { createServer, IncomingMessage } from "node:http";
import {
  Headers,
  HttpApp,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import { NodeHttpServer } from "@effect/platform-node";
import { Cause, Effect, Layer } from "effect";
import { failureFields, type OperatorLog } from "../mcp/operator-log.js";
import { type HttpHandler, type TransportFacts, WORKSPACE_HEADER } from "./handler.js";

export interface ListenOptions {
  readonly host: string;
  readonly port: number;
}

/**
 * How many `Lontar-Workspace` entries the wire carried, from Node's
 * `IncomingMessage.rawHeaders`: a flat `[name, value, name, value, …]` list that
 * keeps every duplicate, which `headers` (and so the Web `Request`) joins with
 * ", ". Header names are ASCII case-insensitive. A dangling final name with no
 * value cannot come from Node's parser; it is counted anyway, because counting
 * more can only refuse more.
 */
export const countWorkspaceHeaders = (rawHeaders: ReadonlyArray<string>): number => {
  let count = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === WORKSPACE_HEADER) {
      count += 1;
    }
  }
  return count;
};

/**
 * What the Node transport saw that the Web `Request` cannot carry. A `source`
 * that is not an `IncomingMessage` is an internal invariant violation — the Node
 * server always supplies one — so it halts the request as a defect: defaulting
 * the count to 0 would fail OPEN for exactly the case this guard exists for.
 */
export const transportFactsOf = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<TransportFacts> =>
  request.source instanceof IncomingMessage
    ? Effect.succeed({ workspaceHeaderCount: countWorkspaceHeaders(request.source.rawHeaders) })
    : Effect.die(new Error("the request's transport source is not a Node IncomingMessage"));

/**
 * The Node wrapper around the Web-standard handler. Everything the server does
 * lives in `handler.ts`; moving to another host means replacing this file
 * (spec §1). The layer also provides `HttpServer`, so a caller can read the
 * bound address — port 0 in tests.
 *
 * A request can fail before `handler` runs: `transportFactsOf` halting, or no
 * Web `Request` being buildable (a `TRACE`, an unparsable Host). The platform
 * answers those with an empty 500 and reports them below the logger's level,
 * so this wrapper writes their one `request` line itself, tags only. A client
 * that hangs up is an interruption, which stays silent.
 */
export const serveHandler = (handler: HttpHandler, listen: ListenOptions, log: OperatorLog) =>
  HttpServer.serve(
    Effect.gen(function* () {
      const facts = yield* transportFactsOf(yield* HttpServerRequest.HttpServerRequest);
      return yield* HttpApp.fromWebHandler((request) => handler(request, facts));
    }).pipe(
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause)
          ? Effect.failCause(cause)
          : Effect.sync(() => {
              log({
                event: "request",
                requestId: randomUUID(),
                ...failureFields(cause),
                status: 500,
              });
              return HttpServerResponse.empty({ status: 500 });
            }),
      ),
    ),
  ).pipe(
    // Spec §6: a workspace path is never logged. `HttpServer.serve` wraps every
    // app in the platform tracer, which records each request header as a span
    // attribute, replacing only the values of its default redaction list
    // (authorization, cookie, set-cookie, x-api-key) with "<redacted>"; the
    // client's directory path would reach any tracer exporter added later.
    // Append the name to that list; spans stay.
    Layer.locallyWith(Headers.currentRedactedNames, (names) => [...names, WORKSPACE_HEADER]),
    Layer.provideMerge(
      NodeHttpServer.layer(() => createServer(), { host: listen.host, port: listen.port }),
    ),
  );
