import { PgClient } from "@effect/sql-pg";
import { Config, type Duration } from "effect";
import { DatabaseUrl, TestDatabaseUrl } from "../config/env.js";

/**
 * pg-pool sets no checkout timer by default. A stopped database refuses at
 * once; what hangs is a caller that finds the pool full, or whose new
 * connection is dialed into a black hole — with no error and no bound, in any
 * long-lived process: the HTTP server and its `/healthz` probe, a running
 * stdio session. The driver already capped its own startup probe at five
 * seconds; this sets that value explicitly and extends it to every later
 * checkout. Five seconds is two orders of magnitude over a local-socket
 * answer, so only the dishonest wait reaches it. Deviation E29 of the
 * personal-central-memory plan.
 */
export const DB_CONNECT_TIMEOUT: Duration.DurationInput = "5 seconds";

/** Pool knobs the suite needs to set beside the production default. */
export interface DatabaseLayerOptions {
  readonly connectTimeout?: Duration.DurationInput | undefined;
  readonly maxConnections?: number | undefined;
}

/**
 * One place where the pool's knobs are set, so the live layers and the tests
 * that drive them cannot drift apart. Every leaf of the `layerConfig` object
 * must itself be a Config — `Config.Wrap`'s type and runtime agree — hence
 * `Config.succeed` for plain values, and an explicit `undefined` where a knob
 * stays at the driver's default.
 */
export const databaseLayer = (url: typeof DatabaseUrl, options: DatabaseLayerOptions = {}) =>
  PgClient.layerConfig({
    url,
    connectTimeout: Config.succeed<Duration.DurationInput | undefined>(
      options.connectTimeout ?? DB_CONNECT_TIMEOUT,
    ),
    maxConnections: Config.succeed<number | undefined>(options.maxConnections),
  });

/**
 * Production client, bound to LONTAR_DATABASE_URL.
 *
 * `layerConfig` takes a Config per field, so the redacted URL never has to be
 * unwrapped in application code on its way to the driver.
 */
export const DatabaseLive = databaseLayer(DatabaseUrl);

/** The same client bound to LONTAR_TEST_DATABASE_URL, for the suite. */
export const TestDatabaseLive = databaseLayer(TestDatabaseUrl);
