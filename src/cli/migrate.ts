import { NodeContext } from "@effect/platform-node";
import { PgMigrator } from "@effect/sql-pg";
import { Effect, Layer } from "effect";
import { fileURLToPath } from "node:url";
import { DatabaseLive, TestDatabaseLive } from "../layers/database.js";

/**
 * An absolute path, resolved from this module rather than from cwd: the MCP
 * server inherits the *project* directory, which is not the package root.
 */
export const migrationsDirectory = fileURLToPath(new URL("../../migrations", import.meta.url));

/**
 * Migrate whichever database the supplied client layer points at.
 *
 * Deviation from the brief (typecheck gate, not D-numbered in the plan): the
 * client parameter is typed `Layer.Layer<ROut, E, R>` with `ROut` generic,
 * not fixed to `never`. A fixed `never` erases the layer's provided services
 * (PgClient, SqlClient) from the type the compiler sees, so `Effect.provide`
 * cannot subtract them from PgMigrator.run's requirements and `runMigrations`
 * comes out requiring `PgClient | SqlClient` instead of `never` — caught by
 * `pnpm typecheck`, not by the test suite.
 */
export const migrateWith = <ROut, E, R>(client: Layer.Layer<ROut, E, R>) =>
  PgMigrator.run({ loader: PgMigrator.fromFileSystem(migrationsDirectory) }).pipe(
    Effect.provide(Layer.mergeAll(client, NodeContext.layer)),
  );

/** Used by the suite; the production entry point lives in src/cli/main.ts. */
export const runMigrations = migrateWith(TestDatabaseLive);

/** Bound to LONTAR_DATABASE_URL, for the `lontar migrate` subcommand. */
export const runProductionMigrations = migrateWith(DatabaseLive);
