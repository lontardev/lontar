import { NodeContext } from "@effect/platform-node";
import { Cause, Effect, Either, Exit, Option } from "effect";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSpaceConfig } from "../config/spaces.js";
import { SpaceConfigUnreadable } from "../errors/app-error.js";
import { readList, writeSpace } from "../schema/space-scope.js";
import { restoreEnv } from "../test-helpers/env.js";
import {
  loadServerSpaceConfig,
  resolveSpace,
  resolveWorkspace,
  SpaceResolver,
} from "./space-resolver.js";

// `default_space` is a space NO path test expects. Previously it was "personal",
// which was also the answer three path tests asserted -- so stubbing matchLength
// to `return null` (path matching entirely disabled) left them all green via the
// fallback. With a distinct fallback, a broken matcher produces a visibly wrong
// answer instead of the right one by accident.
const config = Either.getOrThrow(
  parseSpaceConfig(`
default_space = "fallback"

[[space]]
id    = "fallback"
paths = []

[[space]]
id    = "personal"
paths = ["/home/u/codes/lontar", "/home/u/dotfiles"]

[[space]]
id         = "work-globex"
paths      = ["/home/u/codes/atlas", "/home/u/codes/globex-*"]
reads_from = ["personal"]

[[space]]
id    = "work-deep"
paths = ["/home/u/codes/atlas/vendor"]
`),
);

const resolve = (cwd: string, override: Option.Option<string> = Option.none()) =>
  Either.getOrThrow(resolveSpace(config, cwd, override));

describe("resolveSpace", () => {
  it("honors LONTAR_SPACE above everything else", () => {
    const scope = resolve("/home/u/codes/lontar", Option.some("work-globex"));
    expect(writeSpace(scope)).toBe("work-globex");
  });

  it("matches an exact configured path", () => {
    expect(writeSpace(resolve("/home/u/codes/lontar"))).toBe("personal");
  });

  it("matches a subdirectory of a configured path", () => {
    expect(writeSpace(resolve("/home/u/codes/lontar/src/mcp"))).toBe("personal");
  });

  it("expands a trailing glob segment", () => {
    expect(writeSpace(resolve("/home/u/codes/globex-billing-service"))).toBe("work-globex");
  });

  it("prefers the LONGEST matching prefix when two spaces both match", () => {
    // Both work-globex (/home/u/codes/atlas) and work-deep (/home/u/codes/atlas/vendor) match.
    expect(writeSpace(resolve("/home/u/codes/atlas/vendor/lib"))).toBe("work-deep");
  });

  it("falls back to default_space for an unmapped directory", () => {
    expect(writeSpace(resolve("/home/u/somewhere-else"))).toBe("fallback");
  });

  it("applies reads_from asymmetrically", () => {
    const work = resolve("/home/u/codes/atlas");
    expect([...readList(work)].sort()).toEqual(["personal", "work-globex"]);

    const personal = resolve("/home/u/codes/lontar");
    // Personal must NOT gain read access to work. This is the asymmetry.
    expect(readList(personal)).toEqual(["personal"]);
  });

  it("CONTRACT: a trailing separator in a configured path still matches", () => {
    // Written as "~/codes/trailing/", this matched NEITHER the directory nor any
    // child before normalization -- the space went silently inert and its work
    // was filed into default_space.
    const withSlash = Either.getOrThrow(
      parseSpaceConfig(`
default_space = "fallback"

[[space]]
id    = "fallback"
paths = []

[[space]]
id    = "trailing"
paths = ["/home/u/codes/trailing/"]
`),
    );
    const at = (cwd: string) =>
      writeSpace(Either.getOrThrow(resolveSpace(withSlash, cwd, Option.none())));
    expect(at("/home/u/codes/trailing")).toBe("trailing");
    expect(at("/home/u/codes/trailing/src")).toBe("trailing");
  });

  it("CONTRACT: refuses to guess when two spaces claim cwd at the same depth", () => {
    // `>` is strict, so an equal-length tie used to be settled silently by file
    // order: the loser's memories become invisible and the winner absorbs every
    // write, with nothing logged.
    const ambiguous = Either.getOrThrow(
      parseSpaceConfig(`
default_space = "fallback"

[[space]]
id    = "fallback"
paths = []

[[space]]
id    = "alpha"
paths = ["/home/u/shared"]

[[space]]
id    = "beta"
paths = ["/home/u/shared"]
`),
    );
    const result = resolveSpace(ambiguous, "/home/u/shared/project", Option.none());
    const error = Either.isLeft(result) ? result.left : undefined;
    expect(error?._tag).toBe("WorkspaceAmbiguous");
    // Names both contenders so the config can be fixed; never the directory,
    // which over HTTP is the client's path, nor the unrelated default_space.
    expect(error?.message).toContain('"alpha"');
    expect(error?.message).toContain('"beta"');
    expect(error?.message).not.toContain("/home/u/shared");
    expect(error?.message).not.toContain("default_space");
  });

  it("fails when LONTAR_SPACE names an undeclared space", () => {
    const result = resolveSpace(config, "/home/u/codes/lontar", Option.some("ghost"));
    expect(Either.isLeft(result)).toBe(true);
  });

  it("fails when LONTAR_SPACE is malformed, not just undeclared", () => {
    // "Not_Kebab" fails SpaceId's pattern outright — a distinct failure path
    // from "ghost" above, which is well-formed but simply undeclared.
    const result = resolveSpace(config, "/home/u/codes/lontar", Option.some("Not_Kebab"));
    expect(Either.isLeft(result)).toBe(true);
  });

  it("does not treat a sibling directory sharing a name prefix as a match", () => {
    // /home/u/codes/lontar-scratch is NOT inside /home/u/codes/lontar.
    expect(writeSpace(resolve("/home/u/codes/lontar-scratch"))).toBe("fallback");
    expect(writeSpace(resolve("/home/u/codes/atlas-scratch"))).toBe("fallback");
  });
});

/**
 * The tests above exercise `resolveSpace` directly with in-memory config —
 * they never touch the `SpaceResolver` Effect.Service itself (config file
 * read, LONTAR_CONFIG_PATH / LONTAR_SPACE Config reads, process.cwd()). Task
 * 13's e2e test does exercise that service, but only inside a spawned
 * subprocess (see vitest.config.ts's exclude comment on mcp/stdio.ts) — so
 * these tests provide the in-process coverage on the service body itself.
 */
describe("SpaceResolver (the Effect.Service, not just resolveSpace)", () => {
  const configDir = join(tmpdir(), "lontar-space-resolver-test");
  const configPath = join(configDir, "config.toml");

  const originalConfigPath = process.env["LONTAR_CONFIG_PATH"];
  const originalSpace = process.env["LONTAR_SPACE"];

  afterEach(() => {
    restoreEnv("LONTAR_CONFIG_PATH", originalConfigPath);
    restoreEnv("LONTAR_SPACE", originalSpace);
  });

  it("reads config.toml from LONTAR_CONFIG_PATH and resolves via LONTAR_SPACE", async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      configPath,
      `default_space = "personal"\n\n[[space]]\nid = "personal"\npaths = []\n`,
    );
    process.env["LONTAR_CONFIG_PATH"] = configPath;
    process.env["LONTAR_SPACE"] = "personal";

    const scope = await Effect.runPromise(
      Effect.gen(function* () {
        const resolver = yield* SpaceResolver;
        return resolver.scope;
      }).pipe(Effect.provide(SpaceResolver.Default), Effect.provide(NodeContext.layer)),
    );

    expect(writeSpace(scope)).toBe("personal");
  });

  // The stdio server and `lontar recall` read the README's `~/codes/...` form.
  // Parsed in server mode, that file would fail startup and stop local recall.
  it("CONTRACT: the local resolver accepts ~ paths (local mode)", async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      configPath,
      `default_space = "personal"\n\n[[space]]\nid = "personal"\npaths = ["~/codes/x"]\n`,
    );
    process.env["LONTAR_CONFIG_PATH"] = configPath;
    process.env["LONTAR_SPACE"] = "personal";

    const scope = await Effect.runPromise(
      Effect.gen(function* () {
        const resolver = yield* SpaceResolver;
        return resolver.scope;
      }).pipe(Effect.provide(SpaceResolver.Default), Effect.provide(NodeContext.layer)),
    );

    expect(writeSpace(scope)).toBe("personal");
  });

  // The failure of the config file itself, as the tagged error and nothing else:
  // a `SpaceNotConfigured` here would append "and no default_space set" to a file
  // that was never read, blaming a setting nobody got to.
  const unreadable = async (path: string) => {
    process.env["LONTAR_CONFIG_PATH"] = path;
    delete process.env["LONTAR_SPACE"];
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const resolver = yield* SpaceResolver;
        return resolver.scope;
      }).pipe(Effect.provide(SpaceResolver.Default), Effect.provide(NodeContext.layer)),
    );
    if (!Exit.isFailure(exit)) {
      throw new Error("expected the config read to fail");
    }
    return Cause.failureOption(exit.cause);
  };

  it("CONTRACT: a missing config file fails as SpaceConfigUnreadable, reason not-found", async () => {
    const path = join(configDir, "does-not-exist.toml");
    const failure = await unreadable(path);
    expect(failure).toEqual(Option.some(new SpaceConfigUnreadable({ path, reason: "not-found" })));
  });

  it("CONTRACT: a config path that is a directory fails as SpaceConfigUnreadable, reason unreadable", async () => {
    const path = join(configDir, "a-directory.toml");
    mkdirSync(path, { recursive: true });
    const failure = await unreadable(path);
    expect(failure).toEqual(Option.some(new SpaceConfigUnreadable({ path, reason: "unreadable" })));
  });

  // A root run reads a mode-000 file anyway, so this would pass vacuously there:
  // it is skipped rather than allowed to say nothing.
  it.skipIf(process.getuid?.() === 0)(
    "CONTRACT: a config file the process may not read fails as SpaceConfigUnreadable, reason permission-denied",
    async () => {
      const path = join(configDir, "no-access.toml");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(path, `default_space = "personal"\n`);
      chmodSync(path, 0o000);
      try {
        const failure = await unreadable(path);
        expect(failure).toEqual(
          Option.some(new SpaceConfigUnreadable({ path, reason: "permission-denied" })),
        );
      } finally {
        chmodSync(path, 0o600);
      }
    },
  );

  it("loadServerSpaceConfig reports an unreadable file the same way", async () => {
    const path = join(configDir, "missing-for-server.toml");
    process.env["LONTAR_CONFIG_PATH"] = path;
    const exit = await Effect.runPromiseExit(
      loadServerSpaceConfig.pipe(Effect.provide(NodeContext.layer)),
    );
    expect(Exit.isFailure(exit) && Cause.failureOption(exit.cause)).toEqual(
      Option.some(new SpaceConfigUnreadable({ path, reason: "not-found" })),
    );
  });
});

describe("resolveWorkspace (the HTTP server's per-request entry point)", () => {
  const workspace = (header: string | null) => resolveWorkspace(config, header);
  const written = (header: string | null): string =>
    writeSpace(Either.getOrThrow(workspace(header)));
  const refusal = (header: string): string =>
    Either.match(workspace(header), {
      onLeft: (error) => (error._tag === "WorkspaceHeaderInvalid" ? error.reason : error._tag),
      onRight: (scope) => `resolved to ${writeSpace(scope)}`,
    });

  it("CONTRACT: an absent header resolves to default_space", () => {
    expect(written(null)).toBe("fallback");
  });

  it("CONTRACT: an absolute header resolves through resolveSpace's longest prefix", () => {
    expect(written("/home/u/codes/globex-billing-service/src")).toBe("work-globex");
    expect(written("/home/u/codes/atlas/vendor/lib")).toBe("work-deep");
    expect(written("/srv/somewhere-unmapped")).toBe("fallback");
  });

  it("CONTRACT: a header holding ${ or a relative path is refused, never defaulted", () => {
    expect(refusal("${PWD}")).toBe("unexpanded-variable");
    expect(refusal("/home/u/${PROJECT}")).toBe("unexpanded-variable");
    expect(refusal("codes/globex-billing-service")).toBe("not-absolute");
    expect(refusal("~/codes/globex-billing-service")).toBe("not-absolute");
  });

  it("refuses an empty header rather than reading it as absent", () => {
    // An empty value (an unset PWD at expansion, say; how Claude Code expands an
    // unset variable is unverified until Task 12) must be refused, never read as
    // absent and filed in default_space.
    expect(refusal("")).toBe("not-absolute");
  });

  it("refuses dot segments and doubled slashes, whose text could prefix-match the wrong space", () => {
    expect(refusal("/home/u/codes/lontar/../globex-billing-service")).toBe("not-normalized");
    expect(refusal("/home/u/codes/atlas/./vendor")).toBe("not-normalized");
    expect(refusal("/home/u//codes/atlas")).toBe("not-normalized");
    // Node collapses a LEADING `//` too (POSIX leaves it implementation-defined),
    // so a normalizer that kept it would let this text through to default_space.
    expect(refusal("//home/u/codes/lontar")).toBe("not-normalized");
  });

  it("keeps resolveSpace's refusal to break a tie", () => {
    const tied = Either.getOrThrow(
      parseSpaceConfig(`
default_space = "a"

[[space]]
id    = "a"
paths = ["/srv/shared"]

[[space]]
id    = "b"
paths = ["/srv/shared"]
`),
    );
    const result = resolveWorkspace(tied, "/srv/shared/x");
    expect(Either.isLeft(result) && result.left._tag).toBe("WorkspaceAmbiguous");
  });

  it("CONTRACT: ignores LONTAR_SPACE", () => {
    const original = process.env["LONTAR_SPACE"];
    process.env["LONTAR_SPACE"] = "work-globex";
    try {
      expect(written(null)).toBe("fallback");
      expect(written("/home/u/codes/lontar")).toBe("personal");
    } finally {
      restoreEnv("LONTAR_SPACE", original);
    }
  });
});

describe("loadServerSpaceConfig", () => {
  const configDir = join(tmpdir(), "lontar-server-config-test");
  const original = process.env["LONTAR_CONFIG_PATH"];

  afterEach(() => {
    restoreEnv("LONTAR_CONFIG_PATH", original);
  });

  const load = (toml: string) => {
    mkdirSync(configDir, { recursive: true });
    const path = join(configDir, "config.toml");
    writeFileSync(path, toml);
    process.env["LONTAR_CONFIG_PATH"] = path;
    return Effect.runPromiseExit(loadServerSpaceConfig.pipe(Effect.provide(NodeContext.layer)));
  };

  it("loads a config of absolute paths", async () => {
    const exit = await load(
      `default_space = "personal"\n\n[[space]]\nid = "personal"\npaths = ["/srv/a"]\n`,
    );
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it("CONTRACT: a ~ in the server-mode config fails startup", async () => {
    const exit = await load(
      `default_space = "personal"\n\n[[space]]\nid = "personal"\npaths = ["~/codes/lontar"]\n`,
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });
});
