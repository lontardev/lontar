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

/** The lines before the first one that would push them past `room`. */
const linesThatFit = (lines: readonly string[], room: number): readonly string[] => {
  let used = 0;
  let count = 0;
  for (const line of lines) {
    used += lineCost(line);
    if (used > room) {
      break;
    }
    count += 1;
  }

  return lines.slice(0, count);
};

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
  /** Newest first. Empty when the project is `me`. */
  readonly projectFacts: readonly FactRow[];
  /** Newest first. */
  readonly meFacts: readonly FactRow[];
  /** Every subject's current-fact count, the project's and `me` included. */
  readonly counts: readonly SubjectCount[];
}

const ME_SUBJECT = "me";

/** One line standing for every fact of a subject the session start leaves out. */
export const countLine = (subject: string | null, count: number): string =>
  `${subjectLabel(subject)}: ${count} ${count === 1 ? "fact" : "facts"}; call recall_facts to see them`;

/**
 * Says how many facts of a subject whose facts are shown did not fit, or were
 * past recall's cap. `hidden` is exact: it comes from the subject's count.
 */
export const moreOfSubjectLine = (subject: string, hidden: number): string =>
  `${subject}: ${hidden} more ${hidden === 1 ? "fact" : "facts"}; call recall_facts with subject "${subject}" to see them`;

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
 * The project's facts, then the `[me]` facts, then a closing line for each of
 * the two that has facts not shown, then one count line per other subject, so
 * every fact left out stays visible in a count. All those lines are budgeted
 * before the facts. Of the room left, `me` is sure of a quarter and the project
 * of the rest, and either takes what the other does not use. Each side is cut
 * newest first, as in `renderSessionStart`. Empty when there is nothing to show:
 * an empty space costs no context, so it gets no rule either.
 */
export const renderProjectSessionStart = (view: ProjectSessionStart): string => {
  const others = view.counts
    .filter((c) => c.subject !== view.project && c.subject !== ME_SUBJECT)
    // Code-unit order, not locale, so the order is the same on every machine.
    .sort(
      (a, b) => b.count - a.count || Order.string(subjectLabel(a.subject), subjectLabel(b.subject)),
    );
  const countOf = (subject: string): number =>
    view.counts.find((c) => c.subject === subject)?.count ?? 0;
  // A project named `me` has the `[me]` side only.
  const projectCount = view.project === ME_SUBJECT ? 0 : countOf(view.project);
  const meCount = countOf(ME_SUBJECT);
  const projectLines = view.projectFacts.map(renderSessionFactLine);
  const meLines = view.meFacts.map(renderSessionFactLine);
  if (projectLines.length === 0 && meLines.length === 0 && others.length === 0) {
    return "";
  }

  const room = SESSION_START_LIMIT - READING_RULE.length;
  const allCountLines = others.map((c) => countLine(c.subject, c.count));
  const anythingHidden =
    projectCount > projectLines.length ||
    meCount > meLines.length ||
    totalCost(projectLines) + totalCost(meLines) + totalCost(allCountLines) > room;
  const closingLines = (projectHidden: number, meHidden: number): readonly string[] => [
    ...(projectHidden > 0 ? [moreOfSubjectLine(view.project, projectHidden)] : []),
    ...(meHidden > 0 ? [moreOfSubjectLine(ME_SUBJECT, meHidden)] : []),
  ];
  // Reserved at their widest, as if every fact of both subjects were hidden.
  const closingRoom = anythingHidden ? totalCost(closingLines(projectCount, meCount)) : 0;
  const countLines = fitCountLines(others, allCountLines, room - closingRoom);
  const factRoom = room - closingRoom - totalCost(countLines);

  const meSure = linesThatFit(meLines, Math.floor(factRoom / 4));
  const projectShown = linesThatFit(projectLines, factRoom - totalCost(meSure));
  const meShown = linesThatFit(meLines, factRoom - totalCost(projectShown));

  return [
    READING_RULE,
    ...projectShown,
    ...meShown,
    ...closingLines(projectCount - projectShown.length, meCount - meShown.length),
    ...countLines,
  ].join("\n");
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
 * project's newer facts cannot fill the recall cap first, plus every subject's
 * count. A project named `me` reads the `[me]` facts once.
 */
export const readProjectSessionStart = (
  scope: SpaceScope,
  project: string,
): Effect.Effect<ProjectSessionStart, SqlError | InvalidRecallLimit, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const projectFacts =
      project === ME_SUBJECT ? [] : (yield* recallFacts(scope, { subject: project })).facts;
    const meFacts = (yield* recallFacts(scope, { subject: ME_SUBJECT })).facts;
    const counts = yield* countCurrentFactsBySubject(scope);

    return { project, projectFacts, meFacts, counts };
  });
