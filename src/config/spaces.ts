import { Either, Schema } from "effect";
import { parse as parseToml } from "smol-toml";
import { SpaceNotConfigured } from "../errors/app-error.js";
import { SpaceId } from "../schema/ids.js";

export interface SpaceEntry {
  readonly id: SpaceId;
  readonly paths: readonly string[];
  readonly readsFrom: readonly SpaceId[];
}

export interface SpaceConfig {
  readonly defaultSpace: SpaceId;
  readonly spaces: readonly SpaceEntry[];
}

const RawSpace = Schema.Struct({
  id: Schema.String,
  paths: Schema.optionalWith(Schema.Array(Schema.String), { default: () => [] }),
  reads_from: Schema.optionalWith(Schema.Array(Schema.String), { default: () => [] }),
});

const RawConfig = Schema.Struct({
  default_space: Schema.String,
  space: Schema.optionalWith(Schema.Array(RawSpace), { default: () => [] }),
});

const fail = (detail: string) => Either.left(new SpaceNotConfigured({ cwd: detail }));

/** Expand a leading `~` so config stays portable between machines. */
export const expandHome = (p: string): string =>
  p.startsWith("~/") ? `${process.env["HOME"] ?? "~"}${p.slice(1)}` : p;

/**
 * Expand `~` and strip trailing separators.
 *
 * The strip is not cosmetic. `matchLength` tests `cwd === pattern` or
 * `cwd.startsWith(pattern + "/")`, so a path written `~/codes/atlas/` matched
 * NEITHER the directory itself nor any child (the child test became
 * `.../atlas//`). The space silently went inert and everything written from that
 * repo landed in `default_space` instead — the exact cross-space mis-filing
 * spec section 5 calls structural rather than advisory.
 */
export const normalisePath = (p: string): string => {
  const expanded = expandHome(p);
  const stripped = expanded.replace(/\/+$/, "");
  return stripped === "" ? expanded : stripped;
};

/**
 * `local`: the stdio server and CLI, where `~` is the user's own home.
 * `server`: the HTTP server, where a path names a directory on a CLIENT machine
 * and `~` would expand to the server's home instead (spec decision 9).
 */
export type ConfigMode = "local" | "server";

export const parseSpaceConfig = (
  toml: string,
  mode: ConfigMode = "local",
): Either.Either<SpaceConfig, SpaceNotConfigured> => {
  // smol-toml's `parse` THROWS a TomlError on malformed input. Inside
  // SpaceResolver's Effect.gen that is an uncatchable defect, so the server
  // would die with a raw parser stack instead of the readable startup failure
  // spec §5 promises. Every other failure here is already an Either.
  const parsed = Either.try(() => parseToml(toml));
  if (Either.isLeft(parsed)) {
    return fail("config.toml is not valid TOML");
  }

  const decoded = Schema.decodeUnknownEither(RawConfig)(parsed.right);
  if (Either.isLeft(decoded)) {
    return fail("config.toml is missing default_space or is malformed");
  }
  const raw = decoded.right;

  const ids = Schema.decodeUnknownEither(Schema.Array(SpaceId))(raw.space.map((s) => s.id));
  if (Either.isLeft(ids)) {
    return fail("a space id is not lowercase kebab-case");
  }
  const declared = new Set<string>(ids.right);
  // A Set silently absorbs a duplicate id while `spaces` below keeps BOTH
  // entries, and `scopeFor` resolves by `find`, i.e. the FIRST. So a path could
  // match the second block while the reads_from of the first was applied —
  // silently widening or narrowing read isolation against what was written.
  if (declared.size !== ids.right.length) {
    return fail("two [[space]] blocks declare the same id");
  }

  const defaultSpace = Schema.decodeUnknownEither(SpaceId)(raw.default_space);
  if (Either.isLeft(defaultSpace) || !declared.has(defaultSpace.right)) {
    return fail(`default_space "${raw.default_space}" is not a declared space`);
  }

  const spaces: SpaceEntry[] = [];
  for (const [index, entry] of raw.space.entries()) {
    for (const target of entry.reads_from) {
      if (!declared.has(target)) {
        return fail(`reads_from "${target}" is not a declared space`);
      }
    }
    const id = ids.right[index];
    if (id === undefined) {
      return fail("space list index out of range");
    }

    for (const raw of entry.paths) {
      // Only a TRAILING `*` is supported. `matchLength` keeps just the text
      // before the first `*` and prefix-matches it, so `~/codes/*/client-notes`
      // silently degenerates to "anything under ~/codes/" — far wider than
      // written, and wide enough to capture unrelated repos into a client space.
      const star = raw.indexOf("*");
      if (star !== -1 && star !== raw.length - 1) {
        return fail(`path "${raw}" uses * before the end; only a trailing * is supported`);
      }
      // A leading `~/` would expand to the SERVER's home, which is never where
      // the client's repositories live: the path would match nothing, and its
      // space's memories would fall silently into default_space. Any `~` is
      // refused, not only a leading one: server mode is strict (spec §3).
      if (mode === "server" && raw.includes("~")) {
        return fail("a path uses ~; server mode needs absolute client paths, one per machine");
      }
      // cwd is always absolute, so a relative path can never match and would go
      // unnoticed. Also catches a bare "~", which expandHome leaves untouched
      // because it only rewrites the "~/" prefix.
      if (!normalisePath(raw).startsWith("/")) {
        return fail(`path "${raw}" is not absolute`);
      }
    }

    spaces.push({
      id,
      paths: entry.paths.map(normalisePath),
      readsFrom: entry.reads_from as readonly SpaceId[],
    });
  }

  return Either.right({ defaultSpace: defaultSpace.right, spaces });
};
