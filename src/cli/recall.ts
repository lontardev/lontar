import type { FileSystem } from "@effect/platform";
import type { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Effect } from "effect";
import type { ConfigError } from "effect/ConfigError";
import type {
  InvalidRecallLimit,
  SpaceConfigUnreadable,
  SpaceNotConfigured,
  WorkspaceAmbiguous,
} from "../errors/app-error.js";
import { renderFacts } from "../mcp/tools.js";
import type { SpaceId } from "../schema/ids.js";
import { writeSpace } from "../schema/space-scope.js";
import type { RecallResult } from "../services/fact-store.js";
import { recallFacts } from "../services/fact-store.js";
import { SpaceResolver } from "../services/space-resolver.js";

export interface RecallCliOptions {
  readonly subject?: string | undefined;
  readonly format: "text" | "json";
  readonly limit?: number | undefined;
}

export const renderRecallText = (result: RecallResult): string =>
  result.facts.length === 0 ? "" : renderFacts(result.facts, result.warning);

export const renderRecallJson = (space: SpaceId, result: RecallResult): string =>
  JSON.stringify({
    space,
    capTripped: result.capTripped,
    warning: result.warning,
    facts: result.facts.map((f) => ({
      id: f.id,
      statement: f.statement,
      subject: f.subject,
      validFrom: f.validFrom.toISOString(),
      validTo: f.validTo === null ? null : f.validTo.toISOString(),
      recordedAt: f.recordedAt.toISOString(),
      invalidatedAt: f.invalidatedAt === null ? null : f.invalidatedAt.toISOString(),
      supersedes: f.supersedes,
      source: f.source,
      sourceRef: f.sourceRef,
    })),
  });

export const recallRendered = (
  options: RecallCliOptions,
): Effect.Effect<
  string,
  | ConfigError
  | SqlError
  | SpaceNotConfigured
  | SpaceConfigUnreadable
  | WorkspaceAmbiguous
  | InvalidRecallLimit,
  SqlClient.SqlClient | FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const resolver = yield* SpaceResolver;
    const result = yield* recallFacts(resolver.scope, {
      subject: options.subject,
      limit: options.limit,
    });
    return options.format === "json"
      ? renderRecallJson(writeSpace(resolver.scope), result)
      : renderRecallText(result);
  }).pipe(Effect.provide(SpaceResolver.Default));
