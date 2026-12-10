import { Config } from "effect";

/**
 * The only module that reads process.env for CONFIGURATION. Not the only reader
 * of process.env: `ConfigPath`'s default below reads HOME, and `config/spaces.ts`
 * reads it again to expand a leading `~`. The invariant spec section 9 actually
 * states -- and which does hold -- is that `process.env` is confined to `config/`.
 *
 * `Config.redacted` wraps the value so it cannot be printed: an accidental log
 * of the connection string would publish the database password.
 */
export const DatabaseUrl = Config.redacted("LONTAR_DATABASE_URL");

export const TestDatabaseUrl = Config.redacted("LONTAR_TEST_DATABASE_URL");

/** Path to the TOML file describing spaces. Defaults to the XDG-style location. */
export const ConfigPath = Config.string("LONTAR_CONFIG_PATH").pipe(
  Config.withDefault(`${process.env["HOME"] ?? "."}/.config/lontar/config.toml`),
);

/**
 * XDG state-directory root: $XDG_STATE_HOME, or $HOME/.local/state as fallback.
 * Shared by every lontar file that writes durable state outside the database.
 */
export const xdgStateHome = (env: NodeJS.ProcessEnv): string =>
  env["XDG_STATE_HOME"] ?? `${env["HOME"] ?? "."}/.local/state`;

/** Overrides space resolution entirely. The guaranteed fallback when cwd is unhelpful. */
export const SpaceOverride = Config.option(Config.string("LONTAR_SPACE"));

/**
 * Where `lontar export` writes when --out is omitted. An XDG state directory, not
 * the working directory: defaulting into whatever repository you happen to be
 * standing in would drop a full memory dump into someone's git tree.
 */
export const ExportDir = Config.string("LONTAR_EXPORT_DIR").pipe(
  Config.withDefault(`${xdgStateHome(process.env)}/lontar/export`),
);

/** The HTTP server listens here; Caddy terminates TLS in front of it (spec §5). */
export const HttpHost = Config.string("LONTAR_HTTP_HOST").pipe(Config.withDefault("127.0.0.1"));

export const HttpPort = Config.port("LONTAR_HTTP_PORT").pipe(Config.withDefault(8787));

/**
 * Comma-separated `Origin` values `/mcp` accepts. Empty refuses every request
 * that carries an Origin. Set it from what clients are OBSERVED to send — the
 * request log records each Origin — never from a guess (spec §2).
 */
export const AllowedOrigins = Config.string("LONTAR_ALLOWED_ORIGINS").pipe(Config.withDefault(""));

/** The backup job's success stamp, which `/healthz` reads (spec §5). */
export const BackupStampPath = Config.string("LONTAR_BACKUP_STAMP_PATH").pipe(
  Config.withDefault("/var/lib/lontar/last-backup"),
);
