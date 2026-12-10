import { Either } from "effect";
import { describe, expect, it } from "vitest";
import { parseSpaceConfig } from "./spaces.js";

const validToml = `
default_space = "personal"

[[space]]
id    = "personal"
paths = ["~/codes/lontar", "~/dotfiles"]

[[space]]
id         = "work-globex"
paths      = ["~/codes/atlas", "~/codes/globex-*"]
reads_from = ["personal"]
`;

describe("parseSpaceConfig", () => {
  it("reads spaces, paths and the asymmetric widening", () => {
    const parsed = Either.getOrThrow(parseSpaceConfig(validToml));
    expect(parsed.defaultSpace).toBe("personal");
    expect(parsed.spaces.map((s) => s.id)).toEqual(["personal", "work-globex"]);
    expect(parsed.spaces[1]?.readsFrom).toEqual(["personal"]);
    expect(parsed.spaces[0]?.readsFrom).toEqual([]);
  });

  it("CONTRACT: returns Left on syntactically malformed TOML, never throws", () => {
    // smol-toml's `parse` THROWS a TomlError. Unwrapped, that propagates out
    // of SpaceResolver's Effect.gen as a defect and kills the server with a
    // raw parser stack — the opposite of spec §5's "fail at startup with a
    // readable message". The existing cases below are all syntactically VALID
    // TOML that is semantically wrong, so none of them reach this path.
    const malformed = `default_space = "personal\n[[space\nid = personal`;
    expect(() => parseSpaceConfig(malformed)).not.toThrow();
    const result = parseSpaceConfig(malformed);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left._tag).toBe("SpaceNotConfigured");
    }
  });

  it("fails when default_space is absent — lontar refuses to infer it", () => {
    const result = parseSpaceConfig(`[[space]]\nid = "personal"\npaths = []\n`);
    expect(Either.isLeft(result)).toBe(true);
  });

  it("fails when default_space names a space that was never declared", () => {
    const result = parseSpaceConfig(
      `default_space = "ghost"\n[[space]]\nid = "personal"\npaths = []\n`,
    );
    expect(Either.isLeft(result)).toBe(true);
  });

  it("fails when a space id would violate the database CHECK", () => {
    const result = parseSpaceConfig(
      `default_space = "Personal"\n[[space]]\nid = "Personal"\npaths = []\n`,
    );
    expect(Either.isLeft(result)).toBe(true);
  });

  it("fails when reads_from names an undeclared space", () => {
    const result = parseSpaceConfig(
      `default_space = "personal"\n[[space]]\nid = "personal"\npaths = []\nreads_from = ["ghost"]\n`,
    );
    expect(Either.isLeft(result)).toBe(true);
  });
  it("CONTRACT: expands ~ in paths -- the assertion the 'reads paths' test never made", () => {
    const home = process.env["HOME"] ?? "/root";
    const parsed = Either.getOrThrow(
      parseSpaceConfig(
        `default_space = "personal"\n[[space]]\nid = "personal"\npaths = ["~/codes/lontar"]\n`,
      ),
    );
    // Config paths are written with ~; cwd is always absolute. If expansion
    // regressed, EVERY path pattern would stop matching and every session would
    // fall through to default_space -- silent mis-filing, no error.
    expect(parsed.spaces[0]?.paths).toEqual([`${home}/codes/lontar`]);
  });

  it("strips a trailing separator so the pattern can match its own directory", () => {
    const parsed = Either.getOrThrow(
      parseSpaceConfig(
        `default_space = "personal"\n[[space]]\nid = "personal"\npaths = ["/a/b/"]\n`,
      ),
    );
    expect(parsed.spaces[0]?.paths).toEqual(["/a/b"]);
  });

  it("fails when two [[space]] blocks declare the same id", () => {
    const result = parseSpaceConfig(
      `default_space = "personal"\n[[space]]\nid = "personal"\npaths = []\n[[space]]\nid = "personal"\npaths = ["/a"]\n`,
    );
    expect(Either.isLeft(result)).toBe(true);
  });

  it("fails on a * before the end of a path, which would match far more than written", () => {
    const result = parseSpaceConfig(
      `default_space = "personal"\n[[space]]\nid = "personal"\npaths = ["/home/u/codes/*/notes"]\n`,
    );
    expect(Either.isLeft(result)).toBe(true);
  });

  it("accepts a TRAILING *, the supported glob form", () => {
    const result = parseSpaceConfig(
      `default_space = "personal"\n[[space]]\nid = "personal"\npaths = ["/home/u/codes/globex-*"]\n`,
    );
    expect(Either.isRight(result)).toBe(true);
  });

  it("fails on a relative path, which cwd can never match", () => {
    const result = parseSpaceConfig(
      `default_space = "personal"\n[[space]]\nid = "personal"\npaths = ["codes/lontar"]\n`,
    );
    expect(Either.isLeft(result)).toBe(true);
  });
});

describe("parseSpaceConfig in server mode", () => {
  const withPath = (path: string) =>
    `default_space = "personal"\n\n[[space]]\nid = "personal"\npaths = ["${path}"]\n`;

  it("CONTRACT: rejects a ~ path, which would expand to the server's home", () => {
    const result = parseSpaceConfig(withPath("~/codes/lontar"), "server");
    expect(Either.isLeft(result)).toBe(true);
    // One message covers every ~ path: it says what to use instead and quotes none.
    expect(Either.isLeft(result) && result.left.message).not.toContain("codes/lontar");
  });

  it("accepts the same file in local mode, and absolute paths in server mode", () => {
    expect(Either.isRight(parseSpaceConfig(withPath("~/codes/lontar")))).toBe(true);
    expect(Either.isRight(parseSpaceConfig(withPath("/srv/codes/lontar"), "server"))).toBe(true);
  });
});
