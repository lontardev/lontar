import { Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { FactId } from "../schema/ids.js";
import type { FactRow, RecallResult, SubjectCount } from "../services/fact-store.js";
import { renderSessionFactLine } from "../domain/fact-line.js";
import { READING_RULE } from "./reading-rule.js";
import {
  countLine,
  moreFactsLine,
  moreOfSubjectLine,
  moreSubjectsLine,
  renderProjectSessionStart,
  renderSessionStart,
  SESSION_START_LIMIT,
  sessionProject,
} from "./session-start.js";

const fact = (i: number, statementLength = 150): FactRow => ({
  id: Schema.decodeUnknownSync(FactId)(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`),
  statement: `fact ${String(i)} `.padEnd(statementLength, "x"),
  subject: null,
  validFrom: new Date("2026-10-01T00:00:00.000Z"),
  validTo: null,
  recordedAt: new Date("2026-10-01T00:00:00.000Z"),
  invalidatedAt: null,
  supersedes: null,
  source: "claude-code",
  sourceRef: null,
});

const recall = (count: number, capTripped = false): RecallResult => ({
  facts: Array.from({ length: count }, (_, i) => fact(i)),
  capTripped,
  warning: capTripped ? "dump-all has been outgrown" : null,
});

/**
 * What both renderers lay out: the rule, the fact lines, then the lines after
 * them (the project render's closing and count lines, or the session start's
 * closing line).
 */
const expected = (facts: readonly FactRow[], trailing: readonly string[]): string =>
  [READING_RULE, ...facts.map(renderSessionFactLine), ...trailing].join("\n");

const MORE = /^(\d+)(\+?) more facts in lontar; call recall_facts to see them$/;

/** Facts in a cut render: every line except the rule above them and the closing line. */
const shownCount = (text: string): number => text.split("\n").length - 2;

describe("renderSessionStart", () => {
  it("is empty for an empty space, which must cost no context", () => {
    expect(renderSessionStart(recall(0))).toBe("");
  });

  it("returns every fact, with no closing line, when they fit", () => {
    const result = recall(3);
    expect(renderSessionStart(result)).toBe(expected(result.facts, []));
  });

  it("CONTRACT: never exceeds 8,000 characters, and ends with the N-more line when cut", () => {
    // Hosted §5.7's fixture: 500 facts, far past any budget.
    const text = renderSessionStart(recall(500));
    const lines = text.split("\n");
    const more = MORE.exec(lines.at(-1) ?? "");

    expect(text.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
    expect(more).not.toBeNull();
    expect(lines[0]).toBe(READING_RULE);
    const shown = shownCount(text);
    expect(shown).toBeGreaterThan(0);
    expect(shown + Number(more?.[1])).toBe(500);
    expect(more?.[2]).toBe("");
  });

  it("uses the budget: one more fact would not have fit", () => {
    const result = recall(500);
    const shown = shownCount(renderSessionStart(result));
    const next = result.facts[shown];
    expect(next).toBeDefined();
    const oneMore = expected(result.facts.slice(0, shown + 1), [
      moreFactsLine(500 - shown - 1, false),
    ]);
    expect(oneMore.length).toBeGreaterThan(SESSION_START_LIMIT);
  });

  it("keeps newest-first order and skips nothing before the cut", () => {
    const result = recall(500);
    const lines = renderSessionStart(result).split("\n").slice(1, -1);
    expect(lines).toEqual(result.facts.slice(0, lines.length).map(renderSessionFactLine));
  });

  it("CONTRACT: the session-start render counts the rule line toward its 8,000-character budget", () => {
    // 46 facts fit the budget on their own and not behind the rule line, so a
    // render that left the rule out of its arithmetic would return all 46, uncut.
    const result = recall(46);
    const factsAlone = result.facts.map(renderSessionFactLine).join("\n");
    expect(factsAlone.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
    expect(READING_RULE.length + 1 + factsAlone.length).toBeGreaterThan(SESSION_START_LIMIT);

    const text = renderSessionStart(result);
    expect(text.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
    expect(MORE.exec(text.split("\n").at(-1) ?? "")).not.toBeNull();
    expect(text.split("\n")[0]).toBe(READING_RULE);
  });

  it("CONTRACT: the session-start render counts the closing line toward its 8,000-character budget", () => {
    // At 153 characters, behind the 461-character reading rule, the last fact
    // that fits leaves 189 characters: room for one more 175-character fact line,
    // but not for that line plus the 56-character closing line. So a render that
    // left the closing line out of its arithmetic would keep one more fact and
    // run past the budget. These figures depend on READING_RULE.length: when the
    // rule changes, the oneMoreWithoutClosing pin below can fail, and the length
    // is re-picked by computing the leftover room, not by guessing.
    const facts = Array.from({ length: 500 }, (_, i) => fact(i, 153));
    const text = renderSessionStart({ facts, capTripped: false, warning: null });
    const shown = shownCount(text);
    const oneMoreWithoutClosing = expected(facts.slice(0, shown + 1), []);
    expect(oneMoreWithoutClosing.length).toBeLessThanOrEqual(SESSION_START_LIMIT);

    expect(text.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
    expect(MORE.exec(text.split("\n").at(-1) ?? "")?.[1]).toBe(String(500 - shown));
  });

  it("marks the count as a floor when recall itself tripped its cap", () => {
    const last = renderSessionStart(recall(200, true)).split("\n").at(-1) ?? "";
    expect(MORE.exec(last)?.[2]).toBe("+");
  });

  it("CONTRACT: the session-start render omits id and source", () => {
    const row: FactRow = {
      ...fact(1),
      statement: "prefers pnpm",
      subject: "acme",
      // 23:30 UTC is already the next day at UTC+7; the date shown must be UTC's.
      validFrom: new Date("2026-10-25T23:30:00.000Z"),
      source: "claude-code",
      sourceRef: "session_01RQ",
    };
    const text = renderSessionStart({ facts: [row], capTripped: false, warning: null });
    expect(text.split("\n")[1]).toBe("- prefers pnpm [acme] (since=2026-10-25)");
    for (const leaked of ["id=", row.id, "source=", "claude-code", "session_01RQ"]) {
      expect(text).not.toContain(leaked);
    }
  });

  it("CONTRACT: the session-start date is UTC's, whatever the machine's time zone", () => {
    // CI runs in UTC, where a local-time date reads the same as UTC's, so each
    // row pins a zone on the side of UTC where its instant falls on another day.
    const rows = [
      { tz: "Pacific/Kiritimati", at: "2026-10-25T23:30:00.000Z", date: "2026-10-25" }, // UTC+14
      { tz: "Pacific/Pago_Pago", at: "2026-10-26T00:30:00.000Z", date: "2026-10-26" }, // UTC-11
    ];
    try {
      for (const { tz, at, date } of rows) {
        vi.stubEnv("TZ", tz);
        const row: FactRow = { ...fact(1), statement: "prefers pnpm", validFrom: new Date(at) };
        expect(renderSessionFactLine(row)).toBe(`- prefers pnpm (since=${date})`);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("renders a fact with no subject without a tag", () => {
    const row: FactRow = {
      ...fact(1),
      statement: "prefers pnpm",
      validFrom: new Date("2026-10-25T12:00:00.000Z"),
    };
    const text = renderSessionStart({ facts: [row], capTripped: false, warning: null });
    expect(text.split("\n")[1]).toBe("- prefers pnpm (since=2026-10-25)");
  });
});

/** A fact owned by `subject`, built like `fact(i)`. */
const factOf = (i: number, subject: string | null, statementLength = 150): FactRow => ({
  ...fact(i, statementLength),
  subject,
});

const projectView = (
  projectFacts: readonly FactRow[],
  meFacts: readonly FactRow[],
  counts: readonly SubjectCount[],
) => ({ project: "acme", projectFacts, meFacts, counts });

const factsOf = (subject: string, count: number): readonly FactRow[] =>
  Array.from({ length: count }, (_, i) => factOf(i, subject));

/** The fact lines of a render that carry `subject`'s tag. */
const linesTagged = (text: string, subject: string): readonly string[] =>
  text.split("\n").filter((line) => line.startsWith("- ") && line.includes(` [${subject}] `));

const MORE_OF = /^.+: \d+ more facts?; call recall_facts with subject ".+" to see them$/;

const closingLines = (text: string): readonly string[] =>
  text.split("\n").filter((line) => MORE_OF.test(line));

const MORE_SUBJECTS = /^(\d+) more subjects: (\d+) facts; call recall_facts to see them$/;

describe("renderProjectSessionStart", () => {
  it("CONTRACT: injects this project's facts, then [me] facts, then one count line per other subject", () => {
    const projectFacts = [factOf(1, "acme"), factOf(3, "acme")];
    const meFacts = [factOf(2, "me")];
    const text = renderProjectSessionStart(
      projectView(projectFacts, meFacts, [
        { subject: "acme", count: 2 },
        { subject: "me", count: 1 },
        { subject: "beta", count: 3 },
        { subject: "gamma", count: 1 },
      ]),
    );
    expect(text).toBe(
      expected(
        [...projectFacts, ...meFacts],
        [
          "beta: 3 facts; call recall_facts to see them",
          "gamma: 1 fact; call recall_facts to see them",
        ],
      ),
    );
  });

  it("labels untagged facts (untagged)", () => {
    const facts = [factOf(1, "acme")];
    const text = renderProjectSessionStart(
      projectView(
        facts,
        [],
        [
          { subject: "acme", count: 1 },
          { subject: null, count: 2 },
        ],
      ),
    );
    expect(text).toBe(expected(facts, ["(untagged): 2 facts; call recall_facts to see them"]));
  });

  it("orders count lines by count, largest first, then by name", () => {
    const facts = [factOf(1, "acme")];
    const counts = [
      { subject: "acme", count: 1 },
      { subject: "zeta", count: 2 },
      { subject: "alpha", count: 2 },
      { subject: "beta", count: 5 },
    ];
    expect(
      renderProjectSessionStart(projectView(facts, [], counts))
        .split("\n")
        .slice(2),
    ).toEqual([countLine("beta", 5), countLine("alpha", 2), countLine("zeta", 2)]);

    // Code-unit order, not locale order: "(" < "B" < "b", where localeCompare puts "b" before "B".
    const ties = [
      { subject: "b", count: 1 },
      { subject: "B", count: 1 },
      { subject: null, count: 1 },
    ];
    expect(
      renderProjectSessionStart(projectView(facts, [], ties))
        .split("\n")
        .slice(2),
    ).toEqual([countLine(null, 1), countLine("B", 1), countLine("b", 1)]);
  });

  it("injects [me] facts and every count line when no fact carries the project", () => {
    const facts = [factOf(1, "me")];
    const text = renderProjectSessionStart({
      ...projectView([], facts, [
        { subject: "me", count: 1 },
        { subject: "acme", count: 4 },
      ]),
      project: "new-proj",
    });
    expect(text).toBe(expected(facts, ["acme: 4 facts; call recall_facts to see them"]));
  });

  it("is empty when it has no fact to show and no other subject", () => {
    expect(renderProjectSessionStart(projectView([], [], []))).toBe("");
  });

  it("CONTRACT: never exceeds 8,000 characters, cutting facts but never count lines", () => {
    const facts = factsOf("acme", 120);
    const meFacts = factsOf("me", 40);
    const others = ["s1", "s2", "s3", "s4", "s5"].map((subject, i) => ({
      subject,
      count: 9 - i,
    }));
    const countLines = others.map((c) => countLine(c.subject, c.count));
    const counts = [{ subject: "acme", count: 120 }, { subject: "me", count: 40 }, ...others];
    const text = renderProjectSessionStart(projectView(facts, meFacts, counts));
    const lines = text.split("\n");
    const shown = linesTagged(text, "acme").length;
    const shownMe = linesTagged(text, "me").length;

    expect(text.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
    expect(shown).toBeGreaterThan(0);
    expect(shownMe).toBeGreaterThan(0);
    expect(lines).toEqual([
      READING_RULE,
      ...facts.slice(0, shown).map(renderSessionFactLine),
      ...meFacts.slice(0, shownMe).map(renderSessionFactLine),
      moreOfSubjectLine("acme", 120 - shown),
      moreOfSubjectLine("me", 40 - shownMe),
      ...countLines,
    ]);

    // Exact: one more fact would not have fit.
    const oneMore = expected(
      [...facts.slice(0, shown), ...meFacts.slice(0, shownMe + 1)],
      [
        moreOfSubjectLine("acme", 120 - shown),
        moreOfSubjectLine("me", 40 - shownMe - 1),
        ...countLines,
      ],
    );
    expect(oneMore.length).toBeGreaterThan(SESSION_START_LIMIT);

    // Count lines that crowd the facts out must still leave room for both closing
    // lines, whatever width they happen to leave the budget at.
    for (let width = 100; width <= 120; width++) {
      const crowding = Array.from({ length: 80 }, (_, i) => ({
        subject: String(i).padStart(3, "0").padEnd(width, "x"),
        count: 1,
      }));
      const crowded = renderProjectSessionStart(
        projectView(facts, meFacts, [...counts.slice(0, 2), ...crowding]),
      );
      expect(crowded.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
      expect(closingLines(crowded)).toHaveLength(2);
    }
  });

  it("CONTRACT: never skips a fact that does not fit to show a later, shorter one", () => {
    const first = factOf(1, "acme");
    const tooLong = factOf(2, "acme", SESSION_START_LIMIT);
    const short = factOf(3, "acme");
    // The short fact would fit: only the long one before it keeps it out.
    expect(expected([first, short], [moreOfSubjectLine("acme", 1)]).length).toBeLessThanOrEqual(
      SESSION_START_LIMIT,
    );

    const text = renderProjectSessionStart(
      projectView([first, tooLong, short], [], [{ subject: "acme", count: 3 }]),
    );
    expect(text).toBe(expected([first], [moreOfSubjectLine("acme", 2)]));
  });

  it("CONTRACT: folds the count lines that do not fit into one more-subjects line", () => {
    const names = Array.from({ length: 80 }, (_, i) => String(i).padStart(3, "0").padEnd(120, "x"));
    const text = renderProjectSessionStart(
      projectView(
        [],
        [],
        names.map((subject) => ({ subject, count: 1 })),
      ),
    );
    const lines = text.split("\n");
    const fold = MORE_SUBJECTS.exec(lines.at(-1) ?? "");
    const shown = lines.slice(1, -1);

    expect(text.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
    expect(lines[0]).toBe(READING_RULE);
    expect(fold).not.toBeNull();
    const folded = Number(fold?.[1]);
    expect(shown.length + folded).toBe(80);
    expect(Number(fold?.[2])).toBe(folded);
    expect(shown).toEqual(names.slice(0, shown.length).map((n) => countLine(n, 1)));

    // Exact: one more count line, with the fold line shrunk to match, would not have fit.
    const oneMore = [
      READING_RULE,
      ...names.slice(0, shown.length + 1).map((n) => countLine(n, 1)),
      moreSubjectsLine(folded - 1, folded - 1),
    ].join("\n");
    expect(oneMore.length).toBeGreaterThan(SESSION_START_LIMIT);
  });

  it.each([
    { project: 100, me: 2 },
    { project: 2, me: 100 },
    { project: 0, me: 100 },
  ])("either side uses the other's unused room ($project project, $me me)", ({ project, me }) => {
    const text = renderProjectSessionStart(
      projectView(factsOf("acme", project), factsOf("me", me), [
        { subject: "acme", count: project },
        { subject: "me", count: me },
      ]),
    );
    const [small, large] = project < me ? (["acme", "me"] as const) : (["me", "acme"] as const);

    expect(linesTagged(text, small)).toHaveLength(Math.min(project, me));
    expect(linesTagged(text, large).length).toBeGreaterThan(30);
    expect(closingLines(text)).toEqual([
      moreOfSubjectLine(large, Math.max(project, me) - linesTagged(text, large).length),
    ]);
    expect(text.length).toBeGreaterThan(7_700);
    expect(text.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
  });

  it("gives a project named me one closing line", () => {
    const text = renderProjectSessionStart({
      ...projectView([], factsOf("me", 100), [{ subject: "me", count: 100 }]),
      project: "me",
    });
    expect(closingLines(text)).toEqual([
      moreOfSubjectLine("me", 100 - linesTagged(text, "me").length),
    ]);
  });

  it("CONTRACT: the hidden count is exact when the subject holds more than recall fetched", () => {
    const text = renderProjectSessionStart(
      projectView(factsOf("acme", 200), [], [{ subject: "acme", count: 300 }]),
    );
    expect(text.split("\n").at(-1)).toBe(
      moreOfSubjectLine("acme", 300 - linesTagged(text, "acme").length),
    );
  });

  it("CONTRACT: reserves the closing line when every fetched fact would fit but more exist", () => {
    // The last statement is padded so the fetched lines fill the budget exactly:
    // only the closing line, for the fact recall did not fetch, forces a cut.
    const head = factsOf("acme", 40);
    const headLength = expected(head, []).length;
    const emptyLine = renderSessionFactLine({ ...factOf(40, "acme"), statement: "" });
    const facts = [
      ...head,
      factOf(40, "acme", SESSION_START_LIMIT - headLength - 1 - emptyLine.length),
    ];
    expect(expected(facts, []).length).toBe(SESSION_START_LIMIT);

    const text = renderProjectSessionStart(
      projectView(facts, [], [{ subject: "acme", count: 42 }]),
    );
    expect(text.length).toBeLessThanOrEqual(SESSION_START_LIMIT);
    expect(closingLines(text)).toEqual([moreOfSubjectLine("acme", 2)]);
  });

  it("says fact, not facts, for one hidden fact", () => {
    expect(moreOfSubjectLine("acme", 1)).toBe(
      'acme: 1 more fact; call recall_facts with subject "acme" to see them',
    );
  });
});

describe("sessionProject", () => {
  it("reads lontar/project from _meta", () => {
    expect(sessionProject({ "lontar/project": "acme" })).toBe("acme");
  });

  it("treats a missing, empty, non-string or over-long value as absent", () => {
    expect(sessionProject(undefined)).toBeUndefined();
    expect(sessionProject({})).toBeUndefined();
    expect(sessionProject({ "lontar/project": "" })).toBeUndefined();
    expect(sessionProject({ "lontar/project": 7 })).toBeUndefined();
    expect(sessionProject({ "lontar/project": "x".repeat(121) })).toBeUndefined();
    expect(sessionProject({ "lontar/project": "x".repeat(120) })).toBe("x".repeat(120));
  });
});
