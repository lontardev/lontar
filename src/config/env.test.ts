import { ConfigError, ConfigProvider, Effect, Either, Option, type Config } from "effect";
import { describe, expect, it } from "vitest";
import {
  AllowedOrigins,
  BackupStampPath,
  ConfigPath,
  DatabaseUrl,
  ExportDir,
  HttpHost,
  HttpPort,
  SpaceOverride,
  xdgStateHome,
} from "./env.js";

type Entries = ReadonlyArray<readonly [string, string]>;

/**
 * Reads a Config against an explicit map instead of process.env, so each test
 * states the whole environment it runs under.
 */
const readEither = <A>(config: Config.Config<A>, entries: Entries) =>
  Effect.runSync(
    Effect.either(Effect.withConfigProvider(config, ConfigProvider.fromMap(new Map(entries)))),
  );

const read = <A>(config: Config.Config<A>, entries: Entries): A =>
  Either.getOrThrow(readEither(config, entries));

describe("environment configuration", () => {
  it("defaults the spaces file to ~/.config/lontar/config.toml", () => {
    expect(read(ConfigPath, [])).toBe(`${process.env["HOME"] ?? "."}/.config/lontar/config.toml`);
  });

  it("defaults the export directory to the lontar state directory", () => {
    expect(read(ExportDir, [])).toBe(`${xdgStateHome(process.env)}/lontar/export`);
  });

  it("reads every optional override under the LONTAR_ prefix", () => {
    const entries = [
      ["LONTAR_CONFIG_PATH", "/x/config.toml"],
      ["LONTAR_EXPORT_DIR", "/x/export"],
      ["LONTAR_SPACE", "work"],
    ] as const;
    expect(read(ConfigPath, entries)).toBe("/x/config.toml");
    expect(read(ExportDir, entries)).toBe("/x/export");
    expect(read(SpaceOverride, entries)).toEqual(Option.some("work"));
  });

  it("CONTRACT: the HTTP server listens on loopback by default, behind the TLS proxy", () => {
    // 0.0.0.0 would expose plaintext HTTP past Caddy (spec §5); env.ts is
    // excluded from coverage, so only this test notices a changed default.
    expect(read(HttpHost, [])).toBe("127.0.0.1");
    expect(read(HttpPort, [])).toBe(8787);
  });

  it("defaults the HTTP server to no allowed Origin and the backup stamp path", () => {
    expect(read(AllowedOrigins, [])).toBe("");
    expect(read(BackupStampPath, [])).toBe("/var/lib/lontar/last-backup");
  });

  it("ignores the retired HIPPO_ names, with no fallback", () => {
    // Rename spec decision 4: the old names stop working outright. A leftover
    // HIPPO_SPACE therefore resolves by cwd instead — an accepted cost, recorded
    // there, and pinned here so a quiet fallback cannot creep back in.
    const entries = [
      ["HIPPO_DATABASE_URL", "postgresql://x@localhost/x"],
      ["HIPPO_CONFIG_PATH", "/x/config.toml"],
      ["HIPPO_EXPORT_DIR", "/x/export"],
      ["HIPPO_SPACE", "work"],
    ] as const;
    expect(read(ConfigPath, entries)).toBe(read(ConfigPath, []));
    expect(read(ExportDir, entries)).toBe(read(ExportDir, []));
    expect(read(SpaceOverride, entries)).toEqual(Option.none());
    const url = readEither(DatabaseUrl, entries);
    expect(Either.isLeft(url) && ConfigError.isMissingData(url.left)).toBe(true);
  });
});
