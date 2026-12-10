import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HttpServer } from "@effect/platform";
import { SqlClient } from "@effect/sql";
import {
  Context,
  Effect,
  Either,
  Exit,
  Layer,
  ManagedRuntime,
  Schema,
  Scope,
  Tracer,
} from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { parseSpaceConfig } from "../config/spaces.js";
import { formatOperatorLine } from "../mcp/operator-log.js";
import { SERVER_INSTRUCTIONS } from "../mcp/server.js";
import { createToken } from "../services/token-store.js";
import { runDb, TestDbLayer } from "../test-helpers/db.js";
import { decodeToolResult } from "../test-helpers/mcp-result.js";
import { HEALTH_PROBE_TIMEOUT, makeHandler } from "./handler.js";
import { serveHandler } from "./serve.js";

/**
 * End to end: the real Node server on a random port, driven over real HTTP by
 * the SDK's own StreamableHTTPClientTransport — initialize, then each request
 * on a fresh stateless server (spec §6, Testing).
 */
const managed = ManagedRuntime.make(TestDbLayer);
const scope = Effect.runSync(Scope.make());
let base: string;
let token: string;
let writeToken: string;
// Every operator log line the server wrote, formatted as it reaches stderr.
const lines: string[] = [];
// Every span attribute the server's tracer middleware set, in order.
const spanAttributes: Array<{ key: string; value: string }> = [];

/** The default tracer, with each `attribute` call recorded in `spanAttributes`. */
const capturingTracer = (native: Tracer.Tracer): Tracer.Tracer =>
  Tracer.make({
    span: (...args) => {
      const span = native.span(...args);
      const setAttribute = span.attribute.bind(span);
      span.attribute = (key, value) => {
        spanAttributes.push({ key, value: String(value) });
        setAttribute(key, value);
      };
      return span;
    },
    context: (f, fiber) => native.context(f, fiber),
  });

/** The space id of every fact recorded under `statement`. */
const spacesOf = async (statement: string): Promise<string[]> => {
  const rows = await managed.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ space_id: string }>`SELECT space_id FROM fact WHERE statement = ${statement}`,
    ),
  );
  return rows.map((r) => r.space_id);
};

const connect = async (headers: Record<string, string>): Promise<Client> => {
  const client = new Client({ name: "e2e", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers },
  });
  await client.connect(transport);
  return client;
};

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
  const secrets = await runDb(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal'), ('work', 'Work')`;
      return {
        full: (yield* createToken("claude-code", "full")).token,
        write: (yield* createToken("hermes", "write")).token,
      };
    }),
  );
  token = secrets.full;
  writeToken = secrets.write;

  const stampPath = join(mkdtempSync(join(tmpdir(), "lontar-e2e-http-")), "last-backup");
  writeFileSync(stampPath, new Date().toISOString());
  const spaces = Either.getOrThrow(
    parseSpaceConfig(
      `default_space = "personal"\n\n[[space]]\nid = "personal"\npaths = []\n\n[[space]]\nid = "work"\npaths = ["/srv/e2e/work"]\n`,
      "server",
    ),
  );
  const handler = makeHandler({
    runtime: await managed.runtime(),
    spaces,
    allowedOrigins: new Set(),
    backupStampPath: stampPath,
    healthProbeTimeout: HEALTH_PROBE_TIMEOUT,
    now: () => new Date(),
    log: (fields) => lines.push(formatOperatorLine(fields)),
  });

  const native = await Effect.runPromise(Effect.tracerWith(Effect.succeed));
  const context = await Effect.runPromise(
    Effect.withTracer(
      Layer.buildWithScope(
        serveHandler(handler, { host: "127.0.0.1", port: 0 }, (fields) =>
          lines.push(formatOperatorLine(fields)),
        ),
        scope,
      ),
      capturingTracer(native),
    ),
  );
  const address = Context.get(context, HttpServer.HttpServer).address;
  if (address._tag !== "TcpAddress") {
    throw new Error("expected the server to listen on TCP");
  }
  base = `http://127.0.0.1:${String(address.port)}`;
}, 60_000);

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await managed.dispose();
});

describe("lontar HTTP server, end to end", () => {
  it("initializes the SDK client, lists the six tools and returns the instructions", async () => {
    const client = await connect({ authorization: `Bearer ${token}` });
    expect(client.getServerVersion()?.name).toBe("lontar");
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "forget",
      "recall_facts",
      "remember_fact",
      "remember_note",
      "revise_fact",
      "search_notes",
    ]);
    await client.close();
  });

  it("round-trips a fact into the space the workspace header names", async () => {
    const client = await connect({
      authorization: `Bearer ${token}`,
      "lontar-workspace": "/srv/e2e/work/repo",
    });
    await client.callTool({ name: "remember_fact", arguments: { statement: "e2e work fact" } });
    const recalled = decodeToolResult(
      await client.callTool({ name: "recall_facts", arguments: {} }),
    );
    expect(recalled.text).toContain("e2e work fact");
    expect(recalled.text).toContain("source=claude-code");

    expect(await spacesOf("e2e work fact")).toEqual(["work"]);
    await client.close();
  });

  it("refuses the client a connection with a bad token", async () => {
    await expect(connect({ authorization: "Bearer lontar_pat_nope" })).rejects.toMatchObject({
      code: 401,
    });
  });

  it("CONTRACT: a connected SDK client settles, with no GET reconnect loop", async () => {
    // The client opens a GET stream after initialize. Answered 200, the stream
    // closed with the per-request server and the client reconnected about once
    // a second; its first retry lands 1 s after the stream ends.
    const client = await connect({ authorization: `Bearer ${token}` });
    await client.listTools();
    lines.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(lines).toEqual([]);
    await client.close();
  });

  /** One raw request, for methods and shapes `fetch` will not send. */
  const rawRequest = (method: string, path: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = request(`${base}${path}`, { method }, (res) => {
        res.resume();
        res.on("end", () => {
          resolve(res.statusCode ?? 0);
        });
      });
      req.on("error", reject);
      req.end();
    });

  it("CONTRACT: a request that fails before the handler still ends in one request line", async () => {
    // A Web Request cannot be built for TRACE, so the failure happens in the
    // wrapper, before `makeHandler` runs; it was once a 500 that left no trace.
    lines.length = 0;
    expect(await rawRequest("TRACE", "/mcp")).toBe(500);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\{"event":"request","requestId":"[0-9a-f-]{36}","errorTag":"\w+","status":500\}$/,
    );
  });

  /**
   * `fetch` cannot send one header on two lines; `node:http` can. Node joins the
   * two into one ", "-separated value before any Web Request exists, so only the
   * wrapper's rawHeaders count can see it (extending spec decision 10).
   */
  const postToolCall = (
    workspaceLines: string[],
    statement: string,
  ): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "remember_fact", arguments: { statement } },
      });
      const req = request(
        `${base}/mcp`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "lontar-workspace": workspaceLines,
          },
        },
        (res) => {
          void text(res).then((body) => {
            resolve({ status: res.statusCode ?? 0, body });
          }, reject);
        },
      );
      req.on("error", reject);
      req.end(payload);
    });

  it("CONTRACT: a duplicated Lontar-Workspace header is refused over the wire, and nothing is written", async () => {
    // Joined, the two lines read "/srv/e2e/work/repo, /x": one absolute-looking
    // value that prefix-matches the work space. Refused instead.
    const { status, body } = await postToolCall(
      ["/srv/e2e/work/repo", "/x"],
      "dup header must not land",
    );
    expect(status).toBe(200);
    expect(body).toContain('"isError":true');
    expect(body).toContain("sent more than once");

    expect(await spacesOf("dup header must not land")).toEqual([]);
  });

  it("a single Lontar-Workspace header sent through the same raw client still routes", async () => {
    const { body } = await postToolCall(["/srv/e2e/work/repo"], "single header lands in work");
    expect(body).not.toContain('"isError":true');
    expect(await spacesOf("single header lands in work")).toEqual(["work"]);
  });

  it("CONTRACT: the Lontar-Workspace value never reaches a span attribute, though the request is still traced", async () => {
    // Spec §6: a workspace path is never logged. The platform's tracer middleware
    // records every request header, masking only a short default list, so a
    // span exporter added later would ship the client's directory path.
    const marker = "/srv/e2e/work/leak-marker-4f9c1e";
    const client = await connect({
      authorization: `Bearer ${token}`,
      "lontar-workspace": marker,
    });
    await client.close();

    expect(
      spanAttributes.some((a) => a.key === "url.path" && a.value === "/mcp"),
      "the /mcp request produced no span: the tracer was not wired in",
    ).toBe(true);
    expect(spanAttributes.filter((a) => a.value.includes("leak-marker-4f9c1e"))).toEqual([]);
  });

  it("CONTRACT: a _meta lontar/project value never reaches a span attribute", async () => {
    // The project name is client-chosen, like the workspace path. It travels in
    // the JSON-RPC body, which the platform tracer does not record; this pins
    // that no later change moves it into a header, a path or a span.
    const client = await connect({
      authorization: `Bearer ${token}`,
      "lontar-workspace": "/srv/e2e/work/repo",
    });
    await client.callTool({
      name: "recall_facts",
      arguments: {},
      _meta: { "lontar/sessionStart": true, "lontar/project": "leak-project-7d2a91" },
    });
    await client.close();

    expect(
      spanAttributes.some((a) => a.key === "url.path" && a.value === "/mcp"),
      "the /mcp request produced no span: the tracer was not wired in",
    ).toBe(true);
    expect(spanAttributes.filter((a) => a.value.includes("leak-project-7d2a91"))).toEqual([]);
  });

  it("CONTRACT: a _meta claudecode/toolUseId value never reaches a span attribute", async () => {
    // The tool-use id is client-supplied and stored as source_ref. Like the
    // project name it travels in the JSON-RPC body; this pins that it stays
    // out of every span through a real write.
    const client = await connect({
      authorization: `Bearer ${token}`,
      "lontar-workspace": "/srv/e2e/work/repo",
    });
    const result = await client.callTool({
      name: "remember_fact",
      arguments: { statement: "span leak probe" },
      _meta: { "claudecode/toolUseId": "toolu_01spanleak7d2a91xyzABCDE" },
    });
    await client.close();

    expect(result.isError).not.toBe(true);
    expect(
      spanAttributes.some((a) => a.key === "url.path" && a.value === "/mcp"),
      "the /mcp request produced no span: the tracer was not wired in",
    ).toBe(true);
    expect(spanAttributes.filter((a) => a.value.includes("spanleak7d2a91"))).toEqual([]);
  });

  it("answers /healthz over the wire", async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ database: "ok", backup: "fresh" });
  });

  const JsonRpcReply = Schema.Struct({ result: Schema.Unknown });

  /** A lone JSON-RPC tools/call: exactly what a shell's curl would send, no SDK. */
  const rawToolCall = async (bearer: string, name: string, args: Record<string, unknown>) => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const reply = Schema.decodeUnknownSync(JsonRpcReply)(await response.json());
    return { status: response.status, ...decodeToolResult(reply.result) };
  };

  const factCount = async (id: string): Promise<number> =>
    (
      await managed.runPromise(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ n: number }>`SELECT count(*)::int AS n FROM fact WHERE id = ${id}`,
        ),
      )
    )[0]?.n ?? -1;

  it("CONTRACT: a write token cannot reach forget over HTTP", async () => {
    const owner = await connect({ authorization: `Bearer ${token}` });
    const seeded = decodeToolResult(
      await owner.callTool({
        name: "remember_fact",
        arguments: { statement: "hermes must not delete this" },
      }),
    );
    await owner.close();
    const id = /Remembered fact ([0-9a-f-]{36})\./.exec(seeded.text)?.[1] ?? "";
    lines.length = 0;

    const refused = await rawToolCall(writeToken, "forget", { kind: "fact", id });
    expect(refused.status).toBe(200);
    expect(refused.isError).toBe(true);
    expect(refused.text.startsWith("ScopeInsufficient:")).toBe(true);
    const failed = lines.filter((line) => line.includes('"event":"tool_failed"'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('"tokenName":"hermes"');
    expect(failed[0]).toContain('"tool":"forget"');
    expect(failed[0]).toContain('"errorTag":"ScopeInsufficient"');
    const requestId = /"requestId":"([0-9a-f-]{36})"/.exec(failed[0] ?? "")?.[1] ?? "none";
    expect(refused.text).toContain(`(request ${requestId})`);
    expect(refused.text).not.toContain(id);
    expect(refused.text).not.toContain("hermes");
    expect(await factCount(id)).toBe(1);

    // Twins: the same token reads it; a full token deletes it.
    const read = await rawToolCall(writeToken, "recall_facts", {});
    expect(read.isError).toBe(false);
    expect(read.text).toContain("hermes must not delete this");
    const deleted = await rawToolCall(token, "forget", { kind: "fact", id });
    expect(deleted).toEqual({ status: 200, isError: false, text: `Forgot fact ${id}.` });
    expect(await factCount(id)).toBe(0);
    expect(lines.join("\n")).not.toContain(id);
  });

  it("CONTRACT: a retirement over HTTP records the token that made it", async () => {
    const owner = await connect({ authorization: `Bearer ${token}` });
    const remember = async (statement: string) =>
      /Remembered fact ([0-9a-f-]{36})\./.exec(
        decodeToolResult(await owner.callTool({ name: "remember_fact", arguments: { statement } }))
          .text,
      )?.[1] ?? "";
    const toEnd = await remember("e2e: to be ended by hermes");
    const toCorrect = await remember("e2e: to be corrected by hermes");
    await owner.close();

    const hermes = await connect({ authorization: `Bearer ${writeToken}` });
    const ended = decodeToolResult(
      await hermes.callTool({ name: "revise_fact", arguments: { id: toEnd, reason: "ended" } }),
    );
    const corrected = decodeToolResult(
      await hermes.callTool({
        name: "revise_fact",
        arguments: {
          id: toCorrect,
          reason: "corrected",
          replacement: "e2e: corrected by hermes, successor",
        },
      }),
    );
    await hermes.close();
    expect([ended.isError, corrected.isError]).toEqual([false, false]);

    const rows = await managed.runPromise(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{
          statement: string;
          source: string;
          ended_by: string | null;
          corrected_by: string | null;
        }>`
          SELECT statement, source, ended_by, corrected_by FROM fact
          WHERE statement LIKE 'e2e: %hermes%' ORDER BY statement
        `,
      ),
    );
    expect(rows).toEqual([
      {
        statement: "e2e: corrected by hermes, successor",
        source: "hermes",
        ended_by: null,
        corrected_by: null,
      },
      {
        statement: "e2e: to be corrected by hermes",
        source: "claude-code",
        ended_by: null,
        corrected_by: "hermes",
      },
      {
        statement: "e2e: to be ended by hermes",
        source: "claude-code",
        ended_by: "hermes",
        corrected_by: null,
      },
    ]);
  });
});
