import type { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Effect, Option, Order, Schema } from "effect";
import type { InvalidRecallLimit } from "../errors/app-error.js";
import type { SpaceScope } from "../schema/space-scope.js";
import {
  countCurrentFactsBySubject,
  recallFacts,
  subjectLabel,
  totalFacts,
} from "../services/fact-store.js";
import type { FactRow, RecallResult, SubjectCount } from "../services/fact-store.js";
import { renderSessionFactLine } from "./fact-line.js";
import { READING_RULE } from "./reading-rule.js";

/**
 * Claude Code shows the model only a 2,000-character preview of injected
 * context longer than 10,000 characters (CLAUDE.md, measured on 2.1.285 and
 * 2.1.286), so the server renders the session-start recall to a smaller budget
 * and says what it left out (spec §4, hosted §5.3).
 */
export const SESSION_START_LIMIT = 8_000;

/**
 * `+` when the recall itself tripped its 200-fact or ~10,000-token cap: then
 * the count is a floor, because the store holds more than recall fetched.
 */
export const moreFactsLine = (hidden: number, capTripped: boolean): string =>
  `${hidden}${capTripped ? "+" : ""} more facts in lontar; call recall_facts to see them`;

const lineCost = (line: string): number => 1 + line.length;

const totalCost = (lines: readonly string[]): number =>
  lines.reduce((sum, line) => sum + lineCost(line), 0);

/**
 * Fact lines newest first, cut before the first one that would push them — and
 * the closing line that says how many were cut — past `budget`, the room left
 * for these lines and the newline before each. Never skips a line to fit a
 * later, shorter one: the cut is a point in time, not a sample.
 */
const cutFacts = (
  lines: readonly string[],
  budget: number,
  capTripped: boolean,
): readonly string[] => {
  // A tripped token cap means ~40,000 characters of statements, far past the
  // budget. A tripped count cap means 200 facts, which fit on compact lines
  // only if statement and tag average 16 characters or less; real facts run
  // far longer, so lines that fit are treated as carrying no cap: no closing
  // line, even when the recall tripped one.
  if (totalCost(lines) <= budget) {
    return lines;
  }
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    const next = length + lineCost(line);
    const hiddenAfter = lines.length - kept.length - 1;
    const closing = lineCost(moreFactsLine(hiddenAfter, capTripped));
    if (next + closing > budget) {
      break;
    }
    kept.push(line);
    length = next;
  }
  return [...kept, moreFactsLine(lines.length - kept.length, capTripped)];
};

/**
 * The reading rule, then the facts newest first, as recall returns them, cut
 * before the first fact that would push the text — rule and closing line
 * included — past the budget. Never skips a fact to fit a later, shorter one:
 * the cut is a point in time, not a sample. Empty when the space is: an empty
 * space costs no context, so it gets no rule either.
 */
export const renderSessionStart = (result: RecallResult): string => {
  if (result.facts.length === 0) {
    return "";
  }
  const lines = result.facts.map(renderSessionFactLine);
  return [
    READING_RULE,
    ...cutFacts(lines, SESSION_START_LIMIT - READING_RULE.length, result.capTripped),
  ].join("\n");
};

/** What a project-filtered session start is rendered from (spec §4). */
export interface ProjectSessionStart {
  readonly project: string;
  /** The project's facts and the `[me]` facts, newest first. */
  readonly facts: readonly FactRow[];
  readonly capTripped: boolean;
  /** Every subject's current-fact count, the project's and `me` included. */
  readonly counts: readonly SubjectCount[];
}

const ME_SUBJECT = "me";

/** One line standing for every fact of a subject the session start leaves out. */
export const countLine = (subject: string | null, count: number): string =>
  `${subjectLabel(subject)}: ${count} ${count === 1 ? "fact" : "facts"}; call recall_facts to see them`;

/** Closes the count lines that did not fit the budget. */
export const moreSubjectsLine = (subjects: number, facts: number): string =>
  `${subjects} more subjects: ${facts} facts; call recall_facts to see them`;

/**
 * The count lines that fit `room`, in order, the rest folded into one
 * `moreSubjectsLine`. The fold line's room is reserved at its widest, from the
 * totals over every subject, so it never pushes the text past the budget.
 */
const fitCountLines = (
  others: readonly SubjectCount[],
  lines: readonly string[],
  room: number,
): readonly string[] => {
  if (totalCost(lines) <= room) {
    return lines;
  }
  let used = lineCost(moreSubjectsLine(others.length, totalFacts(others)));
  const kept: string[] = [];
  for (const line of lines) {
    if (used + lineCost(line) > room) {
      break;
    }
    kept.push(line);
    used += lineCost(line);
  }
  const folded = others.slice(kept.length);
  return [...kept, moreSubjectsLine(folded.length, totalFacts(folded))];
};

/**
 * The project's and `[me]` facts in full, then one count line per other
 * subject, so another subject's facts stay visible as a count. The count lines
 * are budgeted before the facts (they sit after them in the output), so facts
 * get what is left, cut newest first as in `renderSessionStart`. Empty when there is
 * nothing to show: an empty space costs no context, so it gets no rule either.
 */
export const renderProjectSessionStart = (view: ProjectSessionStart): string => {
  const others = view.counts
    .filter((c) => c.subject !== view.project && c.subject !== ME_SUBJECT)
    // Code-unit order, not locale, so the order is the same on every machine.
    .sort(
      (a, b) => b.count - a.count || Order.string(subjectLabel(a.subject), subjectLabel(b.subject)),
    );
  if (view.facts.length === 0 && others.length === 0) {
    return "";
  }

  const factLines = view.facts.map(renderSessionFactLine);
  const room = SESSION_START_LIMIT - READING_RULE.length;
  const allCountLines = others.map((c) => countLine(c.subject, c.count));
  // When the facts and every count line fit together nothing is cut and no
  // closing line is needed. Otherwise the facts' closing line must fit too, and
  // is reserved at its widest, since the count lines are placed before the facts.
  const factsCut = factLines.length > 0 && totalCost(factLines) + totalCost(allCountLines) > room;
  const factsClosing = factsCut ? lineCost(moreFactsLine(factLines.length, true)) : 0;
  const countLines = fitCountLines(others, allCountLines, room - factsClosing);
  const shownFacts = cutFacts(factLines, room - totalCost(countLines), view.capTripped);
  return [READING_RULE, ...shownFacts, ...countLines].join("\n");
};

const ProjectName = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120));

/**
 * The project the client says it is working in: `_meta["lontar/project"]`, a
 * string within the `subject` field's bounds. Anything else reads as absent.
 */
export const sessionProject = (
  meta: Readonly<Record<string, unknown>> | undefined,
): string | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ProjectName)(meta?.["lontar/project"]));

/**
 * Reads what a project-filtered session start renders: the project's current
 * facts and the `[me]` facts, each read under its own subject filter so another
 * project's newer facts cannot fill the recall cap first, merged newest first,
 * plus every subject's count. A project named `me` reads the `[me]` facts once.
 */
export const readProjectSessionStart = (
  scope: SpaceScope,
  project: string,
): Effect.Effect<ProjectSessionStart, SqlError | InvalidRecallLimit, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const subjects = project === ME_SUBJECT ? [project] : [project, ME_SUBJECT];
    const results = yield* Effect.forEach(subjects, (subject) => recallFacts(scope, { subject }));
    const counts = yield* countCurrentFactsBySubject(scope);
    return {
      project,
      // Equal (millisecond) timestamps keep the project's facts before the `me` facts.
      facts: results
        .flatMap((r) => r.facts)
        .sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime()),
      capTripped: results.some((r) => r.capTripped),
      counts,
    };
  });
