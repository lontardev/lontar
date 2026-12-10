import { posix } from "node:path";
import { Effect, Either, Option } from "effect";
import { ConfigPath, SpaceOverride } from "../config/env.js";
import type { ConfigMode, SpaceConfig } from "../config/spaces.js";
import { parseSpaceConfig } from "../config/spaces.js";
import {
  SpaceConfigUnreadable,
  SpaceNotConfigured,
  WorkspaceAmbiguous,
  WorkspaceHeaderInvalid,
} from "../errors/app-error.js";
import { SpaceId } from "../schema/ids.js";
import type { SpaceScope } from "../schema/space-scope.js";
import { unsafeMakeSpaceScope } from "../schema/space-scope.js";
import { FileSystem } from "@effect/platform";
import type { PlatformError } from "@effect/platform/Error";
import { Schema } from "effect";

/**
 * Two branches, with deliberately different rules.
 *
 * A LITERAL pattern matches when cwd IS the path or lies strictly beneath it.
 * The trailing separator is what stops `/codes/atlas` from swallowing
 * `/codes/atlas-scratch`, which would file a scratch repo into a client space.
 *
 * A pattern ending in `*` matches by bare prefix on the text before it, with NO
 * separator guard — that is the point: `~/codes/globex-*` is written precisely to
 * match `~/codes/globex-billing-service`. `parseSpaceConfig` rejects a `*` anywhere
 * but the end, because a mid-pattern one would silently discard everything after
 * it and match far more than the author wrote.
 *
 * Returns the matched literal length so the caller can prefer the longest.
 */
const matchLength = (pattern: string, cwd: string): number | null => {
  if (pattern.includes("*")) {
    const [head = ""] = pattern.split("*");
    return cwd.startsWith(head) ? head.length : null;
  }
  if (cwd === pattern || cwd.startsWith(`${pattern}/`)) {
    return pattern.length;
  }
  return null;
};

const scopeFor = (
  config: SpaceConfig,
  id: SpaceId,
): Either.Either<SpaceScope, SpaceNotConfigured> => {
  const entry = config.spaces.find((s) => s.id === id);
  return entry === undefined
    ? Either.left(new SpaceNotConfigured({ cwd: `space "${id}" is not declared` }))
    : Either.right(unsafeMakeSpaceScope(entry.id, entry.readsFrom));
};

export const resolveSpace = (
  config: SpaceConfig,
  cwd: string,
  override: Option.Option<string>,
): Either.Either<SpaceScope, SpaceNotConfigured | WorkspaceAmbiguous> => {
  // 1. LONTAR_SPACE wins outright — the guaranteed fallback when cwd is unhelpful.
  if (Option.isSome(override)) {
    const id = Schema.decodeUnknownEither(SpaceId)(override.value);
    return Either.isLeft(id)
      ? Either.left(
          new SpaceNotConfigured({ cwd: `LONTAR_SPACE="${override.value}" is malformed` }),
        )
      : scopeFor(config, id.right);
  }

  // 2. Longest matching path prefix against the server's cwd.
  let best: { id: SpaceId; length: number } | null = null;
  let tiedWith: SpaceId | null = null;
  for (const entry of config.spaces) {
    for (const pattern of entry.paths) {
      const length = matchLength(pattern, cwd);
      if (length === null) {
        continue;
      }
      if (best === null || length > best.length) {
        best = { id: entry.id, length };
        tiedWith = null;
      } else if (length === best.length && entry.id !== best.id) {
        tiedWith = entry.id;
      }
    }
  }
  // Two DIFFERENT spaces claiming cwd at the same depth is unresolvable, and the
  // comparison above is strict (`>`), so it used to be settled silently by
  // whichever block came first in the file. Space resolution is the one decision
  // here where guessing is never acceptable: the loser's memories become
  // invisible and the winner quietly absorbs every write.
  if (best !== null && tiedWith !== null) {
    return Either.left(new WorkspaceAmbiguous({ first: best.id, second: tiedWith }));
  }
  if (best !== null) {
    return scopeFor(config, best.id);
  }

  // 3. default_space, which parseSpaceConfig has already proven is declared.
  return scopeFor(config, config.defaultSpace);
};

/**
 * The HTTP server's per-request entry point: the client's `Lontar-Workspace`
 * header stands in for `process.cwd()`.
 *
 * LONTAR_SPACE is never consulted. On a server one environment variable would
 * force every request from every client into one space (hosted decision 18).
 *
 * Absent means `default_space` — claude.ai and agents send no header. Present
 * but unusable is REFUSED, never defaulted (spec decision 10): `${PWD}` arriving
 * unexpanded, a relative path, or (plan deviation D6) a path with `.`, `..` or
 * `//` segments, whose text could prefix-match a space the directory is not in. Everything else goes
 * through `resolveSpace`'s own rules, ties included.
 */
export const resolveWorkspace = (
  config: SpaceConfig,
  header: string | null,
): Either.Either<SpaceScope, SpaceNotConfigured | WorkspaceAmbiguous | WorkspaceHeaderInvalid> => {
  if (header === null) {
    return scopeFor(config, config.defaultSpace);
  }
  if (header.includes("${")) {
    return Either.left(new WorkspaceHeaderInvalid({ reason: "unexpanded-variable" }));
  }
  if (!header.startsWith("/")) {
    return Either.left(new WorkspaceHeaderInvalid({ reason: "not-absolute" }));
  }
  if (posix.normalize(header) !== header) {
    return Either.left(new WorkspaceHeaderInvalid({ reason: "not-normalized" }));
  }
  return resolveSpace(config, header, Option.none());
};

/**
 * Maps a platform read failure by its `reason` ONLY. The platform error's own
 * text is dropped on purpose: it can quote the path and the OS message, and the
 * operator's log carries this error's fixed words instead.
 */
const unreadableReason = (error: PlatformError): SpaceConfigUnreadable["reason"] => {
  if (error._tag !== "SystemError") {
    return "unreadable";
  }
  if (error.reason === "NotFound") {
    return "not-found";
  }
  return error.reason === "PermissionDenied" ? "permission-denied" : "unreadable";
};

const readSpaceConfig = (mode: ConfigMode) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* ConfigPath;
    const toml = yield* fs
      .readFileString(path)
      .pipe(
        Effect.mapError(
          (error) => new SpaceConfigUnreadable({ path, reason: unreadableReason(error) }),
        ),
      );
    return yield* parseSpaceConfig(toml, mode);
  });

/**
 * The HTTP server's spaces, parsed in server mode, from LONTAR_CONFIG_PATH (by
 * default `~/.config/lontar/config.toml` of the user the server runs as). The
 * caller runs it once, at startup.
 */
export const loadServerSpaceConfig = readSpaceConfig("server");

export class SpaceResolver extends Effect.Service<SpaceResolver>()("SpaceResolver", {
  effect: Effect.gen(function* () {
    const override = yield* SpaceOverride;
    const config = yield* readSpaceConfig("local");
    const scope = yield* resolveSpace(config, process.cwd(), override);

    // stderr only — stdout is the JSON-RPC channel.
    yield* Effect.logInfo("space resolved").pipe(
      Effect.annotateLogs("write", scope.write),
      Effect.annotateLogs("read", scope.read.join(",")),
    );

    return { scope } as const;
  }),
  dependencies: [],
}) {}
