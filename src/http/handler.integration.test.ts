import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqlClient } from "@effect/sql";
import { Effect, Either, ManagedRuntime, Runtime, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { TestDatabaseUrl } from "../config/env.js";
import { parseSpaceConfig, type SpaceConfig } from "../config/spaces.js";
import { databaseLayer } from "../layers/database.js";
import { formatOperatorLine } from "../mcp/operator-log.js";
import { runDb, TestDbLayer, waitUntilActive } from "../test-helpers/db.js";
import { restoreEnv } from "../test-helpers/env.js";
import { ToolResult, toolText } from "../test-helpers/mcp-result.js";
import { createToken, generateToken, revokeToken } from "../services/token-store.js";
import {
  HEALTH_PROBE_TIMEOUT,
  type HttpDeps,
  makeHandler,
  parseAllowedOrigins,
  type TransportFacts,
} from "./handler.js";
import { BACKUP_MAX_AGE_MS } from "./health.js";

const MARKER = "MARKER-a81f";
const NOW = new Date("2026-10-14T12:00:00.000Z");
const managed = ManagedRuntime.make(TestDbLayer);
const stampDir = mkdtempSync(join(tmpdir(), "lontar-health-"));
const lines: string[] = [];

const spaces = Either.getOrThrow(
  parseSpaceConfig(
    `
default_space = "personal"

[[space]]
id    = "personal"
paths = ["/home/u/codes/lontar"]

[[space]]
id    = "work"
paths = ["/home/u/codes/acme-*"]
`,
    "server",
  ),
);

const stamp = (name: string, content: string): string => {
  const path = join(stampDir, name);
  writeFileSync(path, content);
  return path;
};

let deps: HttpDeps;
let tokens: { claudeCode: string; claudeAi: string; revoked: string };

const handle = (
  request: Request,
  overrides: Partial<HttpDeps> = {},
  transport: TransportFacts = { workspaceHeaderCount: 0 },
): Promise<Response> => makeHandler({ ...deps, ...overrides })(request, transport);

const toolCall = (
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  meta?: Record<string, unknown>,
): Request =>
  new Request("http://lontar.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
    }),
  });

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/** A header present only when it has a value: the wire omits it, never sends "undefined". */
const optionalHeader = (name: string, value: string | undefined): Record<string, string> =>
  value === undefined ? {} : { [name]: value };

const claudeCodeHeaders = (workspace?: string): Record<string, string> => ({
  ...bearer(tokens.claudeCode),
  ...optionalHeader("lontar-workspace", workspace),
});

const ToolReply = Schema.Struct({ result: ToolResult });

const reply = async (response: Response): Promise<{ text: string; isError: boolean }> => {
  expect(response.status).toBe(200);
  return toolText(Schema.decodeUnknownSync(ToolReply)(await response.json()).result);
};

/** One tool call through the handler, decoded: status 200 asserted, text and error flag read. */
const call = async (
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  overrides: Partial<HttpDeps> = {},
  facts?: TransportFacts,
): Promise<{ text: string; isError: boolean }> =>
  reply(await handle(toolCall(name, args, headers), overrides, facts));

const query = <A>(program: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  managed.runPromise(program);

const readFacts = () =>
  query(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql<{
          space_id: string;
          statement: string;
          source: string;
        }>`SELECT space_id, statement, source FROM fact ORDER BY recorded_at`,
    ),
  );
const noDatabase = Runtime.defaultRuntime as unknown as Runtime.Runtime<SqlClient.SqlClient>;

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
  deps = {
    runtime: await managed.runtime(),
    spaces,
    allowedOrigins: parseAllowedOrigins(" https://claude.ai , ,https://example.test"),
    backupStampPath: stamp("fresh", NOW.toISOString()),
    healthProbeTimeout: HEALTH_PROBE_TIMEOUT,
    now: () => NOW,
    log: (fields) => lines.push(formatOperatorLine(fields)),
  };
}, 60_000);

beforeEach(async () => {
  lines.length = 0;
  tokens = await runDb(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO space (id, label) VALUES ('personal', 'Personal'), ('work', 'Work')`;
      const claudeCode = yield* createToken("claude-code", "full");
      const claudeAi = yield* createToken("claude-ai", "full");
      const revoked = yield* createToken("old-laptop", "full");
      yield* revokeToken("old-laptop");
      return { claudeCode: claudeCode.token, claudeAi: claudeAi.token, revoked: revoked.token };
    }),
  );
});

afterAll(async () => {
  await managed.dispose();
});

describe("authentication", () => {
  it("CONTRACT: missing, malformed, unknown and revoked tokens all get the identical 401", async () => {
    const attempts = [
      {},
      { authorization: "Bearer not-a-token" },
      bearer(generateToken()),
      bearer(tokens.revoked),
    ];
    const shapes = await Promise.all(
      attempts.map(async (headers) => {
        const response = await handle(toolCall("recall_facts", {}, headers));
        return {
          status: response.status,
          headers: [...response.headers.entries()],
          body: await response.text(),
        };
      }),
    );
    expect(shapes[0]).toEqual({
      status: 401,
      headers: [["www-authenticate", "Bearer"]],
      body: "",
    });
    for (const shape of shapes) {
      expect(shape).toEqual(shapes[0]);
    }
  });

  it("CONTRACT: no token or Authorization value reaches the log", async () => {
    await handle(toolCall("recall_facts", {}, bearer(tokens.claudeCode)));
    await handle(toolCall("recall_facts", {}, bearer(tokens.revoked)));
    await handle(toolCall("recall_facts", {}, { authorization: `Bearer ${MARKER}` }));
    const log = lines.join("\n");
    expect(lines).toHaveLength(3);
    for (const secret of [tokens.claudeCode, tokens.revoked, MARKER, "Bearer", "lontar_pat_"]) {
      expect(log).not.toContain(secret);
    }
    expect(lines[0]).toContain('"tokenName":"claude-code"');
  });

  it("answers 503, never 401, when the database cannot check the token", async () => {
    const response = await handle(toolCall("recall_facts", {}, bearer(tokens.claudeCode)), {
      runtime: noDatabase,
    });
    expect(response.status).toBe(503);
    expect(lines[0]).toContain('"errorTag":"Defect"');
  });
});

describe("the MCP endpoint", () => {
  it("CONTRACT: a lone tools/call with no initialize succeeds", async () => {
    const result = await call("recall_facts", {}, bearer(tokens.claudeAi));
    expect(result).toEqual({ text: "No facts recorded for this space.", isError: false });
  });

  it("CONTRACT: writes carry the token's name as source", async () => {
    await handle(toolCall("remember_fact", { statement: "from chat" }, bearer(tokens.claudeAi)));
    await handle(toolCall("remember_fact", { statement: "from code" }, bearer(tokens.claudeCode)));
    expect((await readFacts()).map((f) => [f.statement, f.source])).toEqual([
      ["from chat", "claude-ai"],
      ["from code", "claude-code"],
    ]);
  });

  it("CONTRACT: the workspace header chooses the space; absent means personal; ${ or relative is refused", async () => {
    const remember = (statement: string, workspace?: string) =>
      call("remember_fact", { statement }, claudeCodeHeaders(workspace));

    await remember("no header");
    await remember("work repo", "/home/u/codes/acme-app/src");
    await remember("personal repo", "/home/u/codes/lontar");
    const unexpanded = await remember("unexpanded", "${PWD}");
    const relative = await remember("relative", "codes/acme-app");

    expect((await readFacts()).map((f) => [f.statement, f.space_id])).toEqual([
      ["no header", "personal"],
      ["work repo", "work"],
      ["personal repo", "personal"],
    ]);
    expect(unexpanded.isError).toBe(true);
    expect(unexpanded.text).toContain("unexpanded");
    expect(relative.isError).toBe(true);
  });

  it("CONTRACT: the server ignores LONTAR_SPACE", async () => {
    const original = process.env["LONTAR_SPACE"];
    process.env["LONTAR_SPACE"] = "work";
    try {
      await handle(toolCall("remember_fact", { statement: "chat" }, bearer(tokens.claudeAi)));
    } finally {
      restoreEnv("LONTAR_SPACE", original);
    }
    expect((await readFacts()).map((f) => f.space_id)).toEqual(["personal"]);
  });

  it("CONTRACT: a failed tool call logs no argument, result or path", async () => {
    const parseFailure = await call(
      "remember_fact",
      { statement: `${MARKER} ${"x".repeat(600)}` },
      claudeCodeHeaders(`/home/u/codes/${MARKER}`),
    );
    const refused = await call(
      "remember_fact",
      { statement: MARKER },
      claudeCodeHeaders(`/home/u/${MARKER}/../lontar`),
    );

    expect(parseFailure.isError).toBe(true);
    expect(refused.isError).toBe(true);
    expect(lines.filter((l) => l.includes('"event":"tool_failed"'))).toHaveLength(2);
    expect(lines.join("\n")).toContain('"errorTag":"ParseError"');
    expect(lines.join("\n")).toContain('"errorTag":"WorkspaceHeaderInvalid"');
    expect(lines.join("\n")).not.toContain(MARKER);
  });

  it("serves the session-start recall end to end, uncounted", async () => {
    await handle(toolCall("remember_fact", { statement: "a fact" }, bearer(tokens.claudeCode)));
    const result = await reply(
      await handle(
        toolCall("recall_facts", {}, bearer(tokens.claudeCode), { "lontar/sessionStart": true }),
      ),
    );
    const usage = await query(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ n: string }>`SELECT count(*) AS n FROM usage_event`,
      ),
    );
    expect(result.text).toContain("- a fact");
    expect(Number(usage[0]?.n)).toBe(0);
  });
});

describe("the Lontar-Workspace header over HTTP", () => {
  const tied: SpaceConfig = Either.getOrThrow(
    parseSpaceConfig(
      `
default_space = "personal"

[[space]]
id    = "personal"
paths = ["/srv/shared"]

[[space]]
id    = "work"
paths = ["/srv/shared"]
`,
      "server",
    ),
  );

  // `SpaceNotConfigured` is not in this table because no request can reach it:
  // `resolveWorkspace` calls `resolveSpace` with no override, and `scopeFor`
  // fails only on an undeclared id, while every id it receives here is one
  // `parseSpaceConfig` has already proven declared.
  it.each([
    ["an unexpanded variable", `/home/u/\${${MARKER}}`, "WorkspaceHeaderInvalid", {}],
    ["a relative path", `codes/${MARKER}`, "WorkspaceHeaderInvalid", {}],
    ["a path that is not normalized", `/home/u/${MARKER}/../lontar`, "WorkspaceHeaderInvalid", {}],
    [
      "two spaces tied for the directory",
      `/srv/shared/${MARKER}`,
      "WorkspaceAmbiguous",
      { spaces: tied },
    ],
  ] as const)(
    "CONTRACT: %s is refused with a tag, and no log line or reply carries the header",
    async (_label, header, tag, overrides) => {
      const result = await call(
        "remember_fact",
        { statement: "must not be written" },
        { ...claudeCodeHeaders(header), origin: "https://claude.ai" },
        overrides,
      );

      expect(result.isError).toBe(true);
      expect(result.text).not.toContain(MARKER);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('"event":"tool_failed"');
      expect(lines[0]).toContain(`"errorTag":"${tag}"`);
      expect(lines[1]).toContain('"event":"request"');
      expect(lines[1]).toContain('"origin":"https://claude.ai"');
      expect(lines.join("\n")).not.toContain(MARKER);
      expect(await readFacts()).toEqual([]);
    },
  );

  it("CONTRACT: an EMPTY header is refused as not absolute, never filed under the default space", async () => {
    const result = await call(
      "remember_fact",
      { statement: "empty header" },
      claudeCodeHeaders(""),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Lontar-Workspace");
    expect(result.text).toContain("not an absolute path");
    expect(await readFacts()).toEqual([]);
    expect(lines[0]).toContain('"errorTag":"WorkspaceHeaderInvalid"');
  });

  it("CONTRACT: a header the transport saw more than once is refused, whatever its joined text resolves to", async () => {
    // Node joins a repeated header with ", " before a Web Request exists, so the
    // text below would resolve to the FIRST value's space (work) if trusted.
    const joined = `/home/u/codes/acme-app/${MARKER}, /home/u/codes/lontar`;
    const result = await call(
      "remember_fact",
      { statement: "twice" },
      claudeCodeHeaders(joined),
      {},
      {
        workspaceHeaderCount: 2,
      },
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("sent more than once");
    expect(await readFacts()).toEqual([]);
    expect(lines[0]).toContain('"errorTag":"WorkspaceHeaderInvalid"');
    expect(lines.join("\n")).not.toContain(MARKER);
  });

  it.each([
    ["one header entry", { workspaceHeaderCount: 1 }],
    ["no header entry", { workspaceHeaderCount: 0 }],
  ] as const)("trusts the Request when the transport reports %s", async (_label, transport) => {
    const result = await call(
      "remember_fact",
      { statement: "work repo" },
      claudeCodeHeaders("/home/u/codes/acme-app/src"),
      {},
      transport,
    );
    expect(result.isError).toBe(false);
    expect((await readFacts()).map((f) => f.space_id)).toEqual(["work"]);
  });
});

describe("the Origin check", () => {
  it("CONTRACT: an Origin not on the allowlist gets 403; an allowlisted one and a missing one pass", async () => {
    const withOrigin = (origin?: string) =>
      handle(
        toolCall(
          "recall_facts",
          {},
          { ...bearer(tokens.claudeAi), ...optionalHeader("origin", origin) },
        ),
      );
    expect((await withOrigin("https://evil.example")).status).toBe(403);
    expect((await withOrigin("https://claude.ai")).status).toBe(200);
    expect((await withOrigin()).status).toBe(200);
    expect(lines[0]).toContain('"origin":"https://evil.example"');
  });

  it("refuses a foreign Origin before looking at the token", async () => {
    const response = await handle(toolCall("recall_facts", {}, { origin: "https://evil.example" }));
    expect(response.status).toBe(403);
  });
});

describe("methods other than POST on /mcp", () => {
  it.each(["GET", "DELETE"])(
    "CONTRACT: %s gets 405 with Allow: POST, before the token is checked",
    async (method) => {
      // Stateless, so there is no stream to offer: a GET answered 200 opened an
      // SSE stream the per-request server closed at once, and the SDK client
      // reconnected to it once a second for as long as it stayed connected.
      const response = await handle(
        new Request("http://lontar.test/mcp", {
          method,
          headers: { accept: "application/json, text/event-stream" },
        }),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(lines).toEqual([expect.stringContaining('"status":405')]);
      expect(lines[0]).not.toContain("tokenName");
    },
  );
});

describe("/healthz", () => {
  const healthz = (overrides: Partial<HttpDeps>) =>
    handle(new Request("http://lontar.test/healthz"), overrides);

  it("CONTRACT: returns 503 when the last successful backup is more than 36 hours old", async () => {
    const old = new Date(NOW.getTime() - BACKUP_MAX_AGE_MS - 1000).toISOString();
    const response = await healthz({ backupStampPath: stamp("stale", old) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ database: "ok", backup: "stale" });
  });

  it("returns 200 with a fresh backup and a reachable database", async () => {
    const response = await healthz({});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ database: "ok", backup: "fresh" });
  });

  it("returns 503 when the stamp is missing or the database is down", async () => {
    const missing = await healthz({ backupStampPath: join(stampDir, "absent") });
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ database: "ok", backup: "missing" });
    const down = await healthz({ runtime: noDatabase });
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ database: "down", backup: "fresh" });
  });

  it("CONTRACT: a stamp that exists but cannot be read is unreadable, not missing", async () => {
    // A directory fails the read with EISDIR, as a stamp this process may not
    // read fails with EACCES: the backup ran, so "missing" would send the
    // operator after the wrong fault. A directory fails the same way under root.
    const response = await healthz({ backupStampPath: stampDir });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ database: "ok", backup: "unreadable" });
  });

  it("logs the tag of a database failure behind a 503", async () => {
    await healthz({ runtime: noDatabase });
    expect(lines).toEqual([expect.stringContaining('"errorTag":"Defect"')]);
    expect(lines[0]).toContain('"status":503');
  });

  it("CONTRACT: a probe outliving its own budget answers down, not a hang", async () => {
    // The /healthz half of deviation E29 (personal-central-memory plan): the
    // production pool — cap included, the way every real layer is built —
    // reduced to one connection and held by pg_sleep(3). The 150 millis budget
    // is below both the hold and the production connect cap, so only the
    // probe's own timeout can answer "down" inside it; an unbounded probe would
    // answer 200 when the hold ends.
    const busy = ManagedRuntime.make(databaseLayer(TestDatabaseUrl, { maxConnections: 1 }));
    try {
      const sleeping = busy
        .runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT pg_sleep(3)`))
        .catch(() => undefined);
      // Ordering obligation: hold first, probe second — the race itself is
      // documented at waitUntilActive.
      await waitUntilActive("SELECT pg_sleep(3)");
      const started = Date.now();
      const response = await healthz({
        runtime: await busy.runtime(),
        healthProbeTimeout: "150 millis",
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ database: "down", backup: "fresh" });
      // The budget is 150 millis and the hold three seconds: only the budget
      // can produce an answer this early.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(lines).toEqual([expect.stringContaining('"errorTag":"TimeoutException"')]);
      await sleeping;
    } finally {
      await busy.dispose();
    }
  }, 10_000);
});

describe("everything else", () => {
  it("answers 404 off the two routes", async () => {
    expect((await handle(new Request("http://lontar.test/admin"))).status).toBe(404);
  });

  it("turns an unforeseen throw into a logged 500 that names the request, not the error", async () => {
    const response = await handle(new Request("http://lontar.test/healthz"), {
      now: () => {
        throw new Error(MARKER);
      },
    });
    expect(response.status).toBe(500);
    expect(lines[0]).toContain('"errorTag":"Error"');
    expect(lines[0]).not.toContain(MARKER);
  });

  it("answers a throw inside /mcp with the same logged 500, never the error's message", async () => {
    const hostile: SpaceConfig = {
      defaultSpace: spaces.defaultSpace,
      get spaces(): never {
        throw new Error(MARKER);
      },
    };
    const response = await handle(toolCall("recall_facts", {}, bearer(tokens.claudeCode)), {
      spaces: hostile,
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(MARKER);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"errorTag":"Error"');
    expect(lines[0]).toContain('"status":500');
    expect(lines[0]).not.toContain(MARKER);
  });
});
