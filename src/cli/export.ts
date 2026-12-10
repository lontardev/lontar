import { FileSystem } from "@effect/platform";
import type { PlatformError } from "@effect/platform/Error";
import type { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Effect } from "effect";
import type { SpaceNotFound } from "../errors/app-error.js";
import type { SpaceId } from "../schema/ids.js";
import type { FactRecord } from "../services/fact-store.js";
import { allFacts } from "../services/fact-store.js";
import type { NoteRecord } from "../services/note-store.js";
import { allNotes } from "../services/note-store.js";
import { requireSpace } from "./spaces.js";

export interface ExportSummary {
  readonly dir: string;
  readonly facts: number;
  readonly notes: number;
}

/**
 * Every scalar goes through JSON.stringify. YAML's double-quoted scalar uses the
 * same escapes as JSON, so this is valid YAML for ANY string — including a
 * statement containing a colon, a quote, or a newline, all of which a bare YAML
 * scalar would either mis-parse or silently truncate. `null` stays unquoted so it
 * decodes as a null rather than as the four-character string.
 */
const yamlValue = (value: string | null): string =>
  value === null ? "null" : JSON.stringify(value);

const iso = (value: Date | null): string =>
  value === null ? "null" : JSON.stringify(value.toISOString());

// A leading "---" only: the next block's leading "---" doubles as this one's
// terminator, exactly like any other YAML multi-document stream. A trailing
// "---" here too would place two adjacent document markers between every pair
// of facts, which parses as an extra `null` document -- breaking the doc
// comment's claim, below, that no importer needs a bespoke parser.
const factBlock = (fact: FactRecord): string =>
  [
    "---",
    `id: ${yamlValue(fact.id)}`,
    `statement: ${yamlValue(fact.statement)}`,
    `subject: ${yamlValue(fact.subject)}`,
    `valid_from: ${iso(fact.validFrom)}`,
    `valid_to: ${iso(fact.validTo)}`,
    `recorded_at: ${iso(fact.recordedAt)}`,
    `invalidated_at: ${iso(fact.invalidatedAt)}`,
    `supersedes: ${yamlValue(fact.supersedes)}`,
    `source: ${yamlValue(fact.source)}`,
    `source_ref: ${yamlValue(fact.sourceRef)}`,
    `ended_by: ${yamlValue(fact.endedBy)}`,
    `corrected_by: ${yamlValue(fact.correctedBy)}`,
  ].join("\n");

/**
 * A `#`-commented header followed by `---`-delimited blocks: readable as
 * markdown, and simultaneously a valid YAML document stream, so a future importer
 * needs no bespoke parser.
 */
export const renderFactsIndex = (space: SpaceId, facts: readonly FactRecord[], at: Date): string =>
  [
    `# lontar facts — ${space}`,
    `# exported ${at.toISOString()} — ${facts.length} fact(s), all temporal states included`,
    "",
    ...facts.map(factBlock),
    "",
  ].join("\n");

export const renderNoteDocument = (note: NoteRecord): string =>
  [
    "---",
    `id: ${yamlValue(note.id)}`,
    `title: ${yamlValue(note.title)}`,
    `occurred_at: ${iso(note.occurredAt)}`,
    `recorded_at: ${iso(note.recordedAt)}`,
    `superseded_by: ${yamlValue(note.supersededBy)}`,
    `source: ${yamlValue(note.source)}`,
    `source_ref: ${yamlValue(note.sourceRef)}`,
    "---",
    "",
    note.body,
    "",
  ].join("\n");

export const exportSpace = (
  space: SpaceId,
  outDir: string,
): Effect.Effect<
  ExportSummary,
  SqlError | PlatformError | SpaceNotFound,
  SqlClient.SqlClient | FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    yield* requireSpace(space);
    const fs = yield* FileSystem.FileSystem;
    const dir = `${outDir}/${space}`;
    const notesDir = `${dir}/notes`;
    yield* fs.makeDirectory(notesDir, { recursive: true });

    const facts = yield* allFacts(space);
    yield* fs.writeFileString(`${dir}/facts.md`, renderFactsIndex(space, facts, new Date()));

    const notes = yield* allNotes(space);
    // Prune files left by a PREVIOUS export whose note no longer exists -- a
    // note deleted via the `forget` tool must not keep resurrecting on every
    // export into the same (by default, fixed) output directory. Safe against
    // the first-ever export into a fresh directory: readDirectory on the
    // just-created empty notesDir returns [].
    const currentFiles = new Set(notes.map((note) => `${note.id}.md`));
    const existingFiles = yield* fs.readDirectory(notesDir);
    yield* Effect.forEach(
      existingFiles.filter((file) => !currentFiles.has(file)),
      (file) => fs.remove(`${notesDir}/${file}`),
    );
    yield* Effect.forEach(notes, (note) =>
      fs.writeFileString(`${notesDir}/${note.id}.md`, renderNoteDocument(note)),
    );

    return { dir, facts: facts.length, notes: notes.length };
  });
