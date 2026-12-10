import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SqlClient } from "@effect/sql";
import { Effect, Either, ManagedRuntime, Runtime, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { WorkspaceHeaderInvalid } from "../errors/app-error.js";
import { SpaceId, TokenName } from "../schema/ids.js";
import { unsafeMakeSpaceScope } from "../schema/space-scope.js";
import type { TokenScope } from "../schema/token-scope.js";
import { runDb, TestDbLayer } from "../test-helpers/db.js";
import { decodeToolResult } from "../test-helpers/mcp-result.js";
import { formatOperatorLine } from "./operator-log.js";
import { makeServer, type RequestScope, SERVER_INSTRUCTIONS } from "./server.js";

const MARKER = "MARKER-51d0";
const managed = ManagedRuntime.make(TestDbLayer);
const personal: RequestScope = Either.right(
  unsafeMakeSpaceScope(Schema.decodeUnknownSync(SpaceId)("personal"), []),
);
const lines: string[] = [];
// A counter, not a constant: a second `requestId()` call would hand the model an
// id the log line does not carry, and a constant cannot tell the two apart.
let requests = 0;

const connect = async (
  scope: RequestScope,
  source = "claude-ai",
  runtime?: Runtime.Runtime<SqlClient.SqlClient>,
  tokenScope: TokenScope = "full",
): Promise<Client> => {
  const server = makeServer(scope, runtime ?? (await managed.runtime()), {
    source: Schema.decodeUnknownSync(TokenName)(source),
    requestId: () => {
      requests += 1;
      return `req-${String(requests)}`;
    },
    log: (fields) => lines.push(formatOperatorLine(fields)),
    // Equal over HTTP; distinct here so each field is seen to come from its own option.
    tokenName: Schema.decodeUnknownSync(TokenName)(`${source}-token`),
    tokenScope,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "make-server-test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
};

const call = async (client: Client, name: string, args: Record<string, unknown>) =>
  decodeToolResult(await client.callTool({ name, arguments: args }));

/** Seeds an `acme` and a `beta` fact, then returns the session-start recall sent with this `lontar/project`. */
const sessionStartText = async (project: unknown): Promise<string> => {
  await runDb(seedPersonal);
  const client = await connect(personal);
  await call(client, "remember_fact", { statement: "acme fact", subject: "acme" });
  await call(client, "remember_fact", { statement: "beta fact", subject: "beta" });
  return decodeToolResult(
    await client.callTool({
      name: "recall_facts",
      arguments: {},
      _meta: { "lontar/sessionStart": true, "lontar/project": project },
    }),
  ).text;
};

const query = <A>(program: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  managed.runPromise(program);

const seedPersonal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal')`;
});

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

beforeEach(() => {
  lines.length = 0;
  requests = 0;
});

afterAll(async () => {
  await managed.dispose();
});

describe("makeServer", () => {
  it("returns the server instructions on initialize", async () => {
    await runDb(seedPersonal);
    const client = await connect(personal);
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(SERVER_INSTRUCTIONS).toContain("recall_facts");
    expect(SERVER_INSTRUCTIONS).toContain("remember_fact");
  });

  it("CONTRACT: writes carry the configured source", async () => {
    await runDb(seedPersonal);
    const client = await connect(personal, "claude-ai");
    await call(client, "remember_fact", { statement: "written from claude.ai" });
    const rows = await query(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ source: string }>`SELECT source FROM fact`,
      ),
    );
    expect(rows.map((r) => r.source)).toEqual(["claude-ai"]);
  });

  // The scope gate runs before dispatch for ANY known tool, so one known-tool
  // call proves the refusal path for all six.
  it("answers a known tool call with the refusal when no space could be chosen, and logs only its tag", async () => {
    const client = await connect(
      Either.left(new WorkspaceHeaderInvalid({ reason: "not-absolute" })),
    );
    const result = await call(client, "recall_facts", {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain("not an absolute path");
    expect(lines).toEqual([
      '{"event":"tool_failed","requestId":"req-1","tokenName":"claude-ai-token","tool":"recall_facts","errorTag":"WorkspaceHeaderInvalid"}',
    ]);
  });

  it("CONTRACT: a failed call logs no argument, result or path", async () => {
    await runDb(seedPersonal);
    const client = await connect(personal);
    // 501+ characters: a ParseError, whose message quotes the rejected input.
    const result = await call(client, "remember_fact", {
      statement: `${MARKER} ${"x".repeat(600)}`,
    });
    expect(result.isError).toBe(true);
    expect(lines).toEqual([
      '{"event":"tool_failed","requestId":"req-1","tokenName":"claude-ai-token","tool":"remember_fact","errorTag":"ParseError"}',
    ]);
    expect(lines.join("\n")).not.toContain(MARKER);
  });

  it("logs a SqlError's SQLSTATE and constraint, never the row Postgres quotes", async () => {
    // No space row: the insert violates fact_space_id_fkey, and Postgres's own
    // detail would read `Key (space_id)=(personal)`.
    await runDb(Effect.void);
    const client = await connect(personal);
    const result = await call(client, "remember_fact", { statement: MARKER });
    expect(result.isError).toBe(true);
    expect(lines[0]).toContain('"sqlstate":"23503"');
    expect(lines[0]).toContain('"constraint":"fact_space_id_fkey"');
    expect(lines.join("\n")).not.toContain(MARKER);
    expect(lines.join("\n")).not.toContain("Key (");
  });

  it("shows a defect to the model only as a request id the operator can find", async () => {
    // No SqlClient in this runtime: the store's service lookup dies, a defect.
    const client = await connect(
      personal,
      "claude-ai",
      Runtime.defaultRuntime as unknown as Runtime.Runtime<SqlClient.SqlClient>,
    );
    const result = await call(client, "remember_fact", { statement: MARKER });
    expect(result).toEqual({ text: "Unexpected error (request req-1)", isError: true });
    // The same id in both: it is the operator's only link from a user's report
    // to the log, since no cause is ever logged.
    expect(lines).toEqual([
      '{"event":"tool_failed","requestId":"req-1","tokenName":"claude-ai-token","tool":"remember_fact","errorTag":"Defect"}',
    ]);
    expect(lines.join("\n")).not.toContain(MARKER);
  });

  it("CONTRACT: the session-start flag in _meta reaches recall_facts and skips usage", async () => {
    await runDb(seedPersonal);
    const client = await connect(personal);
    await call(client, "remember_fact", { statement: "a fact" });
    await client.callTool({
      name: "recall_facts",
      arguments: {},
      _meta: { "lontar/sessionStart": true },
    });
    const usage = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ n: string }>`SELECT count(*) AS n FROM usage_event`,
    );
    expect(Number((await query(usage))[0]?.n)).toBe(0);
    await call(client, "recall_facts", {});
    expect(Number((await query(usage))[0]?.n)).toBe(1);
  });

  it("CONTRACT: _meta lontar/project reaches the session-start recall", async () => {
    const text = await sessionStartText("acme");
    expect(text).toContain("acme fact");
    expect(text).not.toContain("beta fact");
    expect(text.trimEnd().endsWith("beta: 1 fact; call recall_facts to see them")).toBe(true);
  });

  it("an invalid lontar/project falls back to the unfiltered render", async () => {
    const text = await sessionStartText(42);
    expect(text).toContain("acme fact");
    expect(text).toContain("beta fact");
  });

  /** The `source_ref` of every fact, oldest first. */
  const factSourceRefs = Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ source_ref: string | null }>`SELECT source_ref FROM fact ORDER BY recorded_at`,
  );

  it("CONTRACT: _meta claudecode/toolUseId reaches remember_fact as source_ref", async () => {
    await runDb(seedPersonal);
    const client = await connect(personal);
    await client.callTool({
      name: "remember_fact",
      arguments: { statement: "a fact" },
      _meta: { "claudecode/toolUseId": "toolu_01A9xQ7bKcLmN3pR5sT8vW2y" },
    });
    expect(await query(factSourceRefs)).toEqual([{ source_ref: "toolu_01A9xQ7bKcLmN3pR5sT8vW2y" }]);
  });

  it("CONTRACT: a malformed tool-use id stores NULL and the write still succeeds", async () => {
    await runDb(seedPersonal);
    const client = await connect(personal);
    const result = decodeToolResult(
      await client.callTool({
        name: "remember_fact",
        arguments: { statement: "a fact" },
        _meta: { "claudecode/toolUseId": "toolu_01\nforged" },
      }),
    );
    expect(result.isError).toBe(false);
    expect(await query(factSourceRefs)).toEqual([{ source_ref: null }]);
  });

  it("CONTRACT: the tool-use id never reaches the operator log", async () => {
    await runDb(seedPersonal);
    const client = await connect(personal);
    const result = decodeToolResult(
      await client.callTool({
        name: "revise_fact",
        arguments: { id: "00000000-0000-4000-8000-000000000999", reason: "ended" },
        _meta: { "claudecode/toolUseId": "toolu_01LEAKMARKER7d2a91xyzABCDE" },
      }),
    );
    expect(result.isError).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"errorTag":"FactNotFound"');
    expect(lines.join("\n")).not.toContain("LEAKMARKER7d2a91");
  });

  it("CONTRACT: an unknown tool leaves one log line that names neither the tool nor its arguments", async () => {
    // Probe traffic on a public endpoint is the case worth seeing; the tool name
    // is client-chosen, so the line carries "unknown", never what was sent.
    const client = await connect(personal);
    const result = await call(client, `${MARKER}-no_such_tool`, { statement: MARKER });
    expect(result).toEqual({ text: `Unknown tool: ${MARKER}-no_such_tool`, isError: true });
    expect(lines).toEqual([
      '{"event":"tool_failed","requestId":"req-1","tokenName":"claude-ai-token","tool":"unknown","errorTag":"UnknownTool"}',
    ]);
    expect(lines.join("\n")).not.toContain(MARKER);
  });

  it("CONTRACT: a refused scope tells the model the request id its log line carries", async () => {
    // One `requestId()` call serves both: the counter would hand the log and the
    // text different ids if the text asked again.
    const client = await connect(
      Either.left(new WorkspaceHeaderInvalid({ reason: "not-absolute" })),
    );
    const result = await call(client, "recall_facts", {});
    expect(result).toEqual({
      text: "WorkspaceHeaderInvalid: the Lontar-Workspace header is not an absolute path, so no space can be chosen (request req-1)",
      isError: true,
    });
    expect(requests).toBe(1);
    expect(lines).toEqual([
      '{"event":"tool_failed","requestId":"req-1","tokenName":"claude-ai-token","tool":"recall_facts","errorTag":"WorkspaceHeaderInvalid"}',
    ]);
  });
});

const factIdIn = (text: string): string =>
  /Remembered fact ([0-9a-f-]{36})\./.exec(text)?.[1] ?? "";

const factCount = async (id: string): Promise<number> =>
  (
    await query(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ n: number }>`SELECT count(*)::int AS n FROM fact WHERE id = ${id}`,
      ),
    )
  )[0]?.n ?? -1;

const duplicated: RequestScope = Either.left(new WorkspaceHeaderInvalid({ reason: "duplicated" }));

describe("makeServer token scopes", () => {
  it("CONTRACT: a write token's forget is refused before it runs, and the fact stays", async () => {
    await runDb(seedPersonal);
    const owner = await connect(personal, "claude-code");
    const id = factIdIn((await call(owner, "remember_fact", { statement: "keep me" })).text);
    const hermes = await connect(personal, "hermes", undefined, "write");

    const result = await call(hermes, "forget", { kind: "fact", id });
    expect(result.isError).toBe(true);
    expect(result.text.startsWith("ScopeInsufficient:")).toBe(true);
    expect(result.text.endsWith("(request req-1)")).toBe(true);
    expect(lines).toEqual([
      '{"event":"tool_failed","requestId":"req-1","tokenName":"hermes-token","tool":"forget","errorTag":"ScopeInsufficient"}',
    ]);
    expect(await factCount(id)).toBe(1);
  });

  it("refuses a write token's forget whatever its arguments, and quotes none of them", async () => {
    const hermes = await connect(personal, "hermes", undefined, "write");
    const empty = await call(hermes, "forget", {});
    const hostile = await call(hermes, "forget", { kind: "fact", id: MARKER });
    for (const result of [empty, hostile]) {
      expect(result.isError).toBe(true);
      expect(result.text.startsWith("ScopeInsufficient:")).toBe(true);
    }
    expect(hostile.text).not.toContain(MARKER);
    expect(lines.join("\n")).not.toContain(MARKER);
  });

  it("lists only the tools a token's scope allows", async () => {
    const names = async (tokenScope: TokenScope) =>
      (await (await connect(personal, "x", undefined, tokenScope)).listTools()).tools
        .map((t) => t.name)
        .sort();
    expect(await names("write")).toEqual([
      "recall_facts",
      "remember_fact",
      "remember_note",
      "revise_fact",
      "search_notes",
    ]);
    expect(await names("full")).toHaveLength(6);
  });

  it("checks the token scope after the tool name and before the workspace", async () => {
    const hermes = await connect(duplicated, "hermes", undefined, "write");
    expect((await call(hermes, "forget", { kind: "fact", id: MARKER })).text).toMatch(
      /^ScopeInsufficient:/,
    );
    // Branch tests: a tool the scope allows still meets the workspace refusal,
    // and an unknown tool is still just unknown.
    expect((await call(hermes, "recall_facts", {})).text).toMatch(/^WorkspaceHeaderInvalid:/);
    expect(await call(hermes, "no_such_tool", {})).toEqual({
      text: "Unknown tool: no_such_tool",
      isError: true,
    });
  });

  // Branch test: passes on today's code too; it fails if the check ever
  // refuses more than forget.
  it("lets a write token read, add and retire", async () => {
    await runDb(seedPersonal);
    const hermes = await connect(personal, "hermes", undefined, "write");
    const added = await call(hermes, "remember_fact", {
      statement: "a write token may add",
      valid_from: "2026-01-01T00:00:00Z",
    });
    const recalled = await call(hermes, "recall_facts", {});
    const retired = await call(hermes, "revise_fact", {
      id: factIdIn(added.text),
      reason: "ended",
    });
    expect([added.isError, recalled.isError, retired.isError]).toEqual([false, false, false]);
  });
});
