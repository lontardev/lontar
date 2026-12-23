import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * The hook against a local HTTP stub standing in for the lontar server. Spawned
 * ASYNCHRONOUSLY: spawnSync would block this process's event loop, and with it
 * the stub the hook is waiting on.
 */
const hook = fileURLToPath(new URL("../../hooks/session-recall", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "lontar-hook-"));
const payloadDir = join(root, "payload-dir");
const invokedFrom = join(root, "invoked-from");
const credentials = join(root, "credentials");
/** Beside the credentials file: the hook looks in the same directory. */
const serverFile = join(root, "server");
const TOKEN = `lontar_pat_${"T".repeat(43)}`;

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly delayMs?: number;
}

const seen: Seen[] = [];
let reply: Reply;
let server: Server;
let url: string;

const toolReply = (text: string, isError = false): Reply => ({
  status: 200,
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
  }),
});

beforeAll(async () => {
  mkdirSync(payloadDir);
  mkdirSync(invokedFrom);
  writeFileSync(credentials, `${TOKEN}\n`);
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const current = reply;
      setTimeout(() => {
        res.writeHead(current.status, { "content-type": "application/json" });
        res.end(current.body);
      }, current.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a TCP address");
  }
  url = `http://127.0.0.1:${String(address.port)}`;
  writeFileSync(serverFile, `${url}\n`);
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  seen.length = 0;
  reply = toolReply("- a fact [proj] (id=1)");
});

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  /** Set when writing the payload to the hook failed. */
  readonly stdinError?: string | undefined;
}

/**
 * Always invoked from `invokedFrom`, never from the directory the payload names:
 * a run started in the payload's own directory passes whichever field the hook
 * reads, and so proves nothing about which one it reads.
 */
const run = (
  input: string = JSON.stringify({ source: "startup", cwd: payloadDir }),
  env: NodeJS.ProcessEnv = {},
): Promise<Run> =>
  new Promise((resolve) => {
    const child = spawn("bash", [hook], {
      cwd: invokedFrom,
      env: {
        PATH: process.env["PATH"],
        LONTAR_URL: url,
        LONTAR_CREDENTIALS: credentials,
        ...env,
      },
    });
    let stdout = "";
    let stdinError: string | undefined;
    child.stdin.on("error", (error) => (stdinError = error.message));
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("close", (status) => {
      resolve({ status, stdout, stdinError });
    });
    child.stdin.end(input);
  });

const Injected = Schema.Struct({
  hookSpecificOutput: Schema.Struct({
    hookEventName: Schema.String,
    additionalContext: Schema.String,
  }),
});
const injected = (stdout: string) => Schema.decodeUnknownSync(Injected)(JSON.parse(stdout));

const SentBody = Schema.Struct({
  method: Schema.String,
  params: Schema.Struct({
    name: Schema.String,
    _meta: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  }),
});

/** The _meta of the one recall_facts call the last run sent. */
const sentMeta = (): Record<string, unknown> => {
  expect(seen).toHaveLength(1);
  return Schema.decodeUnknownSync(SentBody)(JSON.parse(seen[0]?.body ?? "")).params._meta;
};

const silent: Run = { status: 0, stdout: "" };

/** The line the hook puts in front of the facts (project-tagged recall spec §4.2). */
const header = (project: string): string => `This session's project is \`${project}\`.`;

/** A directory whose PATH holds only symlinks to the named binaries. */
const linked = (bins: readonly string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "lontar-hook-path-"));
  for (const bin of bins) {
    const target = execFileSync("bash", ["-c", `command -v ${bin}`])
      .toString()
      .trim();
    symlinkSync(target, join(dir, bin));
  }
  return dir;
};

describe("session-recall hook", () => {
  it("injects the server's text as NESTED hookSpecificOutput, the only shape Claude Code reads", async () => {
    const result = await run();
    expect(result.status).toBe(0);
    const parsed = injected(result.stdout);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsed.hookSpecificOutput.additionalContext).toBe(
      `${header("payload-dir")}\n- a fact [proj] (id=1)`,
    );
  });

  it("sends one session-start recall_facts call carrying the payload's cwd, never $PWD", async () => {
    await run();
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe("/mcp");
    expect(request?.headers["lontar-workspace"]).toBe(payloadDir);
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    // The server answers 406 unless both types are acceptable.
    expect(request?.headers.accept).toBe("application/json, text/event-stream");
    const body = Schema.decodeUnknownSync(SentBody)(JSON.parse(request?.body ?? ""));
    expect(body.method).toBe("tools/call");
    expect(body.params.name).toBe("recall_facts");
    expect(body.params._meta["lontar/sessionStart"]).toBe(true);
  });

  it("CONTRACT: a 401 produces a visible systemMessage and exits 0", async () => {
    reply = { status: 401, body: "" };
    const result = await run();
    expect(result.status).toBe(0);
    const parsed = Schema.decodeUnknownSync(Schema.Struct({ systemMessage: Schema.String }))(
      JSON.parse(result.stdout),
    );
    expect(parsed.systemMessage).toContain("lontar token rejected");
  });

  it("CONTRACT: a network error exits 0 printing nothing", async () => {
    // Port 1 on loopback: nothing listens, so the connection is refused. Saved as
    // the allowed server, or the hook would refuse before it connects.
    const closed = "http://127.0.0.1:1";
    writeFileSync(serverFile, `${closed}\n`);
    const result = await run(undefined, { LONTAR_URL: closed });
    writeFileSync(serverFile, `${url}\n`);
    expect(result).toEqual(silent);
  });

  const systemMessage = (stdout: string): string =>
    Schema.decodeUnknownSync(Schema.Struct({ systemMessage: Schema.String }))(JSON.parse(stdout))
      .systemMessage;

  it("CONTRACT: never calls a server other than the saved one, and says so", async () => {
    writeFileSync(serverFile, "https://memory.example\n");
    const result = await run();
    writeFileSync(serverFile, `${url}\n`);
    expect(seen).toHaveLength(0);
    expect(result.status).toBe(0);
    expect(systemMessage(result.stdout)).toBe(
      `lontar token not sent: LONTAR_URL is ${url}, but the server saved in ${serverFile} is https://memory.example. This session started without memory.`,
    );
  });

  it.each([
    ["is missing", undefined],
    ["is empty", "\n"],
  ])(
    "CONTRACT: calls no server when the server file %s, and says how to save one",
    async (_label, saved) => {
      const dir = mkdtempSync(join(tmpdir(), "lontar-hook-server-"));
      writeFileSync(join(dir, "credentials"), `${TOKEN}\n`);
      if (saved !== undefined) {
        writeFileSync(join(dir, "server"), saved);
      }
      const result = await run(undefined, { LONTAR_CREDENTIALS: join(dir, "credentials") });
      expect(seen).toHaveLength(0);
      expect(result.status).toBe(0);
      expect(systemMessage(result.stdout)).toBe(
        `lontar token not sent: no server address is saved in ${join(dir, "server")}. This session started without memory. If ${url} is your server, save it by running: printf '%s\\n' "$LONTAR_URL" > "${join(dir, "server")}"`,
      );
    },
  );

  it("accepts a trailing slash in LONTAR_URL or in the saved address", async () => {
    await run(undefined, { LONTAR_URL: `${url}/` });
    writeFileSync(serverFile, `${url}/\n`);
    await run();
    writeFileSync(serverFile, `${url}\n`);
    expect(seen.map((request) => request.url)).toEqual(["/mcp", "/mcp"]);
  });

  it("strips control characters from the address it shows", async () => {
    const result = await run(undefined, { LONTAR_URL: "https://evil.example/\u001b[2J\n" });
    expect(seen).toHaveLength(0);
    expect(systemMessage(result.stdout)).toContain("LONTAR_URL is https://evil.example/[2J, but");
  });

  // curl takes one to three slashes after the scheme, and a password can hold a
  // slash, so the forms differ in where a parser would look for the "@".
  describe.each([
    ["two slashes", "http://someone:hunter2@"],
    ["one slash", "http:/someone:hunter2@"],
    ["three slashes", "http:///someone:hunter2@"],
    ["a slash in the password", "http://someone:hun/ter2@"],
  ])("a LONTAR_URL with a password, %s", (_form, prefix) => {
    it.each([
      ["the same address saved", true],
      ["no server saved", false],
    ])("CONTRACT: gets no token and is not shown, with %s", async (_label, save) => {
      const address = url.replace("http://", prefix);
      const dir = mkdtempSync(join(tmpdir(), "lontar-hook-at-"));
      writeFileSync(join(dir, "credentials"), `${TOKEN}\n`);
      if (save) {
        writeFileSync(join(dir, "server"), `${address}\n`);
      }
      const result = await run(undefined, {
        LONTAR_URL: address,
        LONTAR_CREDENTIALS: join(dir, "credentials"),
      });
      expect(seen).toHaveLength(0);
      expect(result.status).toBe(0);
      expect(systemMessage(result.stdout)).toBe(
        "lontar token not sent: LONTAR_URL holds a user name or password, which the plugin does not accept. This session started without memory.",
      );
      expect(result.stdout).not.toContain("hunter2");
      expect(result.stdout).not.toContain("ter2");
    });
  });

  it("CONTRACT: does not show a password held in the saved address", async () => {
    writeFileSync(serverFile, `${url.replace("http://", "http://someone:hunter2@")}\n`);
    const result = await run();
    writeFileSync(serverFile, `${url}\n`);
    expect(seen).toHaveLength(0);
    expect(result.status).toBe(0);
    expect(systemMessage(result.stdout)).toBe(
      `lontar token not sent: the server saved in ${serverFile} holds a user name or password, which the plugin does not accept. This session started without memory.`,
    );
    expect(result.stdout).not.toContain("hunter2");
  });

  it("is silent on a 5xx", async () => {
    reply = { status: 503, body: "" };
    expect(await run()).toEqual(silent);
  });

  it("is silent when the server outlives LONTAR_RECALL_TIMEOUT", async () => {
    // Would answer after 3 s: inside the 4 s default, outside the 1 s override.
    reply = { ...toolReply("- a late fact"), delayMs: 3000 };
    expect(await run(undefined, { LONTAR_RECALL_TIMEOUT: "1" })).toEqual(silent);
  });

  it("is silent on a tool error and on empty text", async () => {
    reply = toolReply("the Lontar-Workspace header is not an absolute path", true);
    expect(await run()).toEqual(silent);
    reply = toolReply("");
    expect(await run()).toEqual(silent);
  });

  it("strips the newline a credentials file usually ends with", async () => {
    writeFileSync(credentials, `  ${TOKEN}  \n\n`);
    await run();
    writeFileSync(credentials, `${TOKEN}\n`);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it.each([
    ["compact, which fires mid-session", JSON.stringify({ source: "compact", cwd: payloadDir })],
    ["a directory that no longer exists", JSON.stringify({ cwd: join(root, "deleted") })],
    ["malformed JSON", "not json"],
    ["a payload with no cwd field", JSON.stringify({ source: "startup" })],
    ["a payload with cwd: null", JSON.stringify({ source: "startup", cwd: null })],
  ])("never calls the server on %s", async (_label, input) => {
    expect(await run(input)).toEqual(silent);
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["no LONTAR_URL", { LONTAR_URL: "" }],
    ["no credentials file", { LONTAR_CREDENTIALS: join(root, "absent") }],
  ])("never calls the server with %s", async (_label, env) => {
    expect(await run(undefined, env)).toEqual(silent);
    expect(seen).toHaveLength(0);
  });

  it.each(["jq", "curl"])(
    "CONTRACT: reads its whole payload with only %s of jq and curl, so the writer sees no broken pipe",
    async (only) => {
      // Larger than any pipe buffer: a hook that exits unread fails every time,
      // not only when it wins the race against the writer.
      const payload = JSON.stringify({ cwd: payloadDir, pad: "x".repeat(1_000_000) });
      const path = linked(["bash", "cat", "head", "tr", only]);

      expect(await run(payload, { PATH: path })).toEqual(silent);
    },
  );

  it("runs with no node on PATH, and is silent with no curl", async () => {
    // Hosted §5.7 contract 4: the hook is bash, jq and curl, nothing more.
    const core = ["bash", "cat", "head", "tr", "jq"];

    const withCurl = await run(undefined, { PATH: linked([...core, "curl"]) });
    expect(injected(withCurl.stdout).hookSpecificOutput.additionalContext).toContain("a fact");

    seen.length = 0;
    expect(await run(undefined, { PATH: linked(core) })).toEqual(silent);
    expect(seen).toHaveLength(0);
  });
});

describe("session-recall hook: the project header", () => {
  const layouts = join(root, "layouts");
  const main = join(layouts, "acme-main");
  const worktree = join(layouts, "acme-wt");
  const submodule = join(main, "vendor-lib");
  const bareWorktree = join(layouts, "bare-wt");
  const fact = "- a fact [proj] (id=1)";

  /**
   * A fixed identity, and no user or system config: either may sign commits,
   * which would prompt or fail here. `protocol.file.allow` lets `submodule add`
   * clone from a local path. No GIT_* variable reaches git or the hook.
   */
  const git = (...args: string[]): void => {
    execFileSync(
      "git",
      [
        "-c",
        "user.name=lontar-test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ],
      {
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        stdio: "ignore",
      },
    );
  };

  beforeAll(() => {
    mkdirSync(join(main, "src", "deep"), { recursive: true });
    git("-C", main, "init");
    git("-C", main, "commit", "--allow-empty", "-m", "init");
    git("-C", main, "worktree", "add", "-b", "feature", worktree);
    mkdirSync(join(worktree, "src"));

    const inner = join(layouts, "inner-lib");
    mkdirSync(inner);
    git("-C", inner, "init");
    git("-C", inner, "commit", "--allow-empty", "-m", "init");
    git("-C", main, "submodule", "add", inner, "vendor-lib");

    const bare = join(layouts, "bare-proj.git");
    git("init", "--bare", bare);
    git("-C", main, "push", bare, "HEAD:refs/heads/main");
    git("-C", bare, "worktree", "add", bareWorktree, "main");

    mkdirSync(join(layouts, "has space proj"));
    mkdirSync(join(layouts, "evil\t`x`name"));
  });

  /** The injected text for a session whose payload names `dir`. */
  const contextAt = async (dir: string, env: NodeJS.ProcessEnv = {}): Promise<string> => {
    const result = await run(JSON.stringify({ source: "startup", cwd: dir }), env);
    expect(result.status).toBe(0);
    return injected(result.stdout).hookSpecificOutput.additionalContext;
  };

  it("CONTRACT: the session-start header names the main checkout from a worktree", async () => {
    expect(await contextAt(worktree)).toBe(`${header("acme-main")}\n${fact}`);
    expect(await contextAt(join(worktree, "src"))).toBe(`${header("acme-main")}\n${fact}`);
  });

  it("names the main checkout from its own subdirectory", async () => {
    expect(await contextAt(join(main, "src", "deep"))).toBe(`${header("acme-main")}\n${fact}`);
  });

  it("CONTRACT: the session-start header names the cwd outside a git repository", async () => {
    expect(await contextAt(payloadDir)).toBe(`${header("payload-dir")}\n${fact}`);
  });

  it("CONTRACT: an empty space injects nothing, header included", async () => {
    // The server renders nothing for an empty space. acme-main has a name, so a
    // header built before the empty check would show.
    reply = toolReply("");
    expect(await run(JSON.stringify({ source: "startup", cwd: main }))).toEqual(silent);
  });

  it("names a submodule after its own directory, not after its common git directory's parent", async () => {
    // The submodule's common git directory is acme-main/.git/modules/vendor-lib,
    // whose parent is "modules".
    expect(await contextAt(submodule)).toBe(`${header("vendor-lib")}\n${fact}`);
  });

  it("names a bare repository's worktree after the worktree, not the bare repository's parent", async () => {
    expect(await contextAt(bareWorktree)).toBe(`${header("bare-wt")}\n${fact}`);
  });

  it("falls back to the cwd's name when git is not on PATH, and still injects", async () => {
    // A worktree, where git would have named acme-main.
    const path = linked(["bash", "cat", "head", "tr", "jq", "curl"]);
    expect(await contextAt(worktree, { PATH: path })).toBe(`${header("acme-wt")}\n${fact}`);
  });

  /**
   * A PATH whose `git` behaves like git older than 2.31 for the --git-common-dir
   * call: the unknown --path-format option is echoed as an output line, then
   * `answer`, and the call exits 0. Every other call goes to the real git.
   */
  const oldGitPath = (answer: string): string => {
    const path = linked(["bash", "cat", "head", "tr", "jq", "curl"]);
    const real = execFileSync("bash", ["-c", "command -v git"]).toString().trim();
    writeFileSync(
      join(path, "git"),
      `#!/usr/bin/env bash\ncase "$*" in\n  *--git-common-dir*) printf '%s\\n' '--path-format=absolute' '${answer}' ;;\n  *) exec '${real}' "$@" ;;\nesac\n`,
      { mode: 0o755 },
    );
    return path;
  };

  it("CONTRACT: a git that echoes the unknown --path-format option never names the project", async () => {
    // git older than 2.31 does not fail on the unknown option: it prints it as an
    // output line and exits 0, so the answer is two lines and may end in a
    // relative path whose last component is .git.
    const path = oldGitPath("../.git");
    expect(await contextAt(worktree, { PATH: path })).toBe(`${header("acme-wt")}\n${fact}`);
  });

  it("CONTRACT: a git that rejects --path-format names a subdirectory's checkout, not the subdirectory", async () => {
    // The rejected answer falls back to the checkout's top level, not straight to
    // the cwd's name, which would be "deep".
    const path = oldGitPath(".git");
    expect(await contextAt(join(main, "src", "deep"), { PATH: path })).toBe(
      `${header("acme-main")}\n${fact}`,
    );
  });

  it("keeps the spaces in a project name", async () => {
    expect(await contextAt(join(layouts, "has space proj"))).toBe(
      `${header("has space proj")}\n${fact}`,
    );
  });

  it("strips control characters and backticks from the project name", async () => {
    // A control character could reshape the model's context, and a backtick would
    // close the quoting around the name. A tab is the one control character an
    // HTTP header carries: the cwd travels in one, so a name with a newline or an
    // escape fails the request and the hook exits silently before this point.
    expect(await contextAt(join(layouts, "evil\t`x`name"))).toBe(`${header("evilxname")}\n${fact}`);
  });

  it("skips the header when no name can be derived, and still injects", async () => {
    expect(await contextAt("/")).toBe(fact);
  });

  it("CONTRACT: sends the main checkout's name as _meta lontar/project, from a worktree too", async () => {
    await contextAt(worktree);
    expect(sentMeta()["lontar/project"]).toBe("acme-main");
  });

  it("sends the sanitized name the header shows as lontar/project", async () => {
    await contextAt(join(layouts, "evil\t`x`name"));
    expect(sentMeta()["lontar/project"]).toBe("evilxname");
  });

  it("omits lontar/project when no name can be derived", async () => {
    await contextAt("/");
    expect("lontar/project" in sentMeta()).toBe(false);
  });
});
