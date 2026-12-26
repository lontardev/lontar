import { existsSync, readFileSync, statSync } from "node:fs";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { CAP_WARNING_LEAD, SUBJECT_LIST_LEAD, subjectLabel } from "../services/fact-store.js";
import { WORK_RULE } from "../mcp/work-rule.js";

/**
 * These assertions ARE the plugin design's Global Constraints (spec §9.2). They
 * are cheap, and the failure they prevent is expensive: an absolute home path or
 * the server's own name in a shipped file works perfectly on the author's machine
 * and is broken-on-arrival for everyone else, with no error to point at.
 *
 * Decoded through effect/Schema rather than raw JSON.parse: `JSON.parse` returns
 * `any`, which strictTypeChecked's no-unsafe-member-access rejects outright, and
 * a decode failure names the offending field instead of surfacing as `undefined`
 * three assertions later.
 */
const read = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const parse = <A, I>(schema: Schema.Schema<A, I>, path: string): A =>
  Schema.decodeUnknownSync(schema)(JSON.parse(read(path)));

const McpConfig = Schema.Struct({
  mcpServers: Schema.Struct({
    lontar: Schema.Struct({
      type: Schema.String,
      url: Schema.String,
      headers: Schema.Record({ key: Schema.String, value: Schema.String }),
      headersHelper: Schema.String,
      command: Schema.optional(Schema.Unknown),
      env: Schema.optional(Schema.Unknown),
    }),
  }),
});

const HooksConfig = Schema.Struct({
  hooks: Schema.Struct({
    SessionStart: Schema.Array(
      Schema.Struct({
        matcher: Schema.String,
        hooks: Schema.Array(Schema.Struct({ command: Schema.String, async: Schema.Boolean })),
      }),
    ),
  }),
});

const Marketplace = Schema.Struct({
  plugins: Schema.Array(Schema.Struct({ name: Schema.String, source: Schema.String })),
});

const Manifest = Schema.Struct({ name: Schema.String });

const SHIPPED = [
  ".claude-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
  "hooks/hooks.json",
  "hooks/session-recall",
  "hooks/auth-header",
  "skills/remember/SKILL.md",
  "README.md",
];

// Generic only: an absolute home path is broken on arrival for everyone else, and
// shipped files reach the server through ${LONTAR_URL}, never its name. Names of
// the author's own projects and spaces are checked by a private scan, never
// listed in a public file (publication design §6.3).
const SHIPPED_NEVER = ["/home/", "me.lontar.dev"];

describe("shipped plugin files", () => {
  it.each(SHIPPED)("%s carries no home path and not the server's name", (path) => {
    const source = read(path);
    for (const needle of SHIPPED_NEVER) {
      expect(source).not.toContain(needle);
    }
  });

  it("registers the HTTP server through LONTAR_URL and ships no credential", () => {
    const server = parse(McpConfig, ".claude-plugin/plugin.json").mcpServers.lontar;
    expect(server.type).toBe("http");
    expect(server.url).toBe("${LONTAR_URL}/mcp");
    // The session's directory chooses the space on the server (spec §3).
    // Nothing else is static: the token comes from the helper, read from a
    // mode-0600 file, so no tracked file and no environment variable holds it.
    expect(server.headers).toEqual({ "Lontar-Workspace": "${PWD}" });
    expect(server.headersHelper).toBe("${CLAUDE_PLUGIN_ROOT}/hooks/auth-header");
    expect(server.command).toBeUndefined();
    expect(server.env).toBeUndefined();
  });

  it("ships no root .mcp.json, so a session opened in this repo has no project config to warn about", () => {
    // CONTRACT: the repository is both the plugin and a directory Claude Code opens
    // as a project. A root .mcp.json is read at project scope too, where
    // ${CLAUDE_PLUGIN_ROOT} is unset: the /mcp dialog then shows a [Contains
    // warnings] entry for lontar, and no `${CLAUDE_PLUGIN_ROOT:-…}` fallback fixes
    // it, because the plugin loader substitutes only the exact token. The server is
    // registered in plugin.json instead.
    expect(existsSync(new URL("../../.mcp.json", import.meta.url))).toBe(false);
  });

  it("declares a SessionStart hook that excludes compact", () => {
    const [entry] = parse(HooksConfig, "hooks/hooks.json").hooks.SessionStart;
    expect(entry).toBeDefined();
    expect(entry?.matcher).toBe("startup|clear");
    expect(entry?.hooks[0]?.command).toContain("${CLAUDE_PLUGIN_ROOT}/hooks/session-recall");
    // async:false — the facts must be in context before the first user message.
    expect(entry?.hooks[0]?.async).toBe(false);
  });

  it("is a marketplace whose single plugin is the repository itself", () => {
    const marketplace = parse(Marketplace, ".claude-plugin/marketplace.json");
    const manifest = parse(Manifest, ".claude-plugin/plugin.json");
    expect(marketplace.plugins).toHaveLength(1);
    expect(marketplace.plugins[0]?.source).toBe(".");
    // The marketplace entry and the manifest must agree, or installing the
    // plugin by name resolves to nothing.
    expect(marketplace.plugins[0]?.name).toBe(manifest.name);
  });

  // CONTRACT: a git-sourced install re-copies the plugin only when its computed
  // version changes. A pinned `version` string would freeze every machine on the
  // first snapshot until someone remembered to bump it; with none, the version is
  // the commit SHA. Keys are enumerated through a Record because Schema.Struct
  // drops undeclared keys, so a decoded Manifest could never show `version`.
  it("plugin.json carries no version, so a git-sourced install tracks commits", () => {
    const keys = Object.keys(
      parse(
        Schema.Record({ key: Schema.String, value: Schema.Unknown }),
        ".claude-plugin/plugin.json",
      ),
    );
    expect(keys).toContain("name");
    expect(keys).not.toContain("version");
  });

  it.each(["hooks/session-recall", "hooks/auth-header"])("%s is executable", (file) => {
    const mode = statSync(new URL(`../../${file}`, import.meta.url)).mode;
    expect(mode & 0o111).toBeTruthy();
  });

  // CONTRACT: the same SKILL.md is uploaded to claude.ai as a ZIP and loaded by
  // other agents (memory-organization spec §5.5, §5.6). claude.ai enforces the
  // Agent Skills limit of 1,024 description characters, tighter than any Claude
  // Code listing cap; a strict YAML parser rejects a plain scalar holding ": ";
  // and a `${…}` placeholder expands only inside a Claude Code plugin.
  it("CONTRACT: the remember skill stays portable", () => {
    const source = read("skills/remember/SKILL.md");
    const lines = source.split("\n");
    expect(lines[0]).toBe("---");
    const close = lines.indexOf("---", 1);
    expect(close).toBeGreaterThan(0);
    const frontmatter = lines.slice(1, close);
    expect(frontmatter).toHaveLength(2);
    const name = /^name: (\S.*)$/.exec(frontmatter[0] ?? "")?.[1];
    const description = /^description: (\S.*)$/.exec(frontmatter[1] ?? "")?.[1] ?? "";
    expect(name).toBe("remember");
    expect(description).not.toBe("");
    // A block scalar (`|` or `>`) would put the real text on later lines.
    expect(description).not.toMatch(/^[|>]/);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).not.toContain(": ");
    // " #" starts a comment in a plain scalar, silently cutting the description.
    expect(description).not.toContain(" #");
    expect(source).not.toContain("${");
  });

  // CONTRACT: facts hidden at session start are normal, so the skill starts no
  // review from a session-start line. A review is the user's request, or an offer
  // made when two facts in view contradict each other.
  it("CONTRACT: the remember skill starts no review from a session-start line", () => {
    const source = read("skills/remember/SKILL.md");
    // The first `description:` line is the frontmatter's.
    const description = /^description: (.*)$/m.exec(source)?.[1] ?? "";
    // Every line session start prints about hidden facts ends "to see them".
    expect(source).not.toContain("to see them");
    expect(source).not.toContain("more facts");
    expect(description).toContain("contradict");
  });

  // CONTRACT: the work sentence exists twice, in the server instructions and in
  // the skill (spec §7.3); the instructions import the constant, and this test is
  // what keeps the skill's copy equal to it.
  it("CONTRACT: the remember skill carries the server's work sentence verbatim", () => {
    expect(read("skills/remember/SKILL.md")).toContain(WORK_RULE);
  });

  // CONTRACT: review mode finds the subjects to recall in the capped recall's
  // warning; rewording the warning must fail here, not silently strand a review
  // on the facts one call could hold.
  it("CONTRACT: the remember skill quotes the capped recall's warning and subject list", () => {
    const source = read("skills/remember/SKILL.md");
    expect(source).toContain(`"${CAP_WARNING_LEAD}"`);
    expect(source).toContain(`"${SUBJECT_LIST_LEAD} …"`);
    expect(source).toContain(`\`${subjectLabel(null)}\``);
  });

  it("emits the NESTED hookSpecificOutput shape Claude Code consumes", () => {
    const hook = read("hooks/session-recall");
    expect(hook).toContain("hookSpecificOutput");
    expect(hook).toContain('hookEventName: "SessionStart"');
    // A top-level {"additionalContext": …} is the Copilot/SDK form: valid JSON,
    // exit 0, and NOTHING injected — invisible, because this hook is silent by
    // design. Pin the shape rather than trusting a reviewer's eye.
    expect(hook).not.toMatch(/jq -Rs\s*\\?\s*'\{additionalContext/);
  });
});
