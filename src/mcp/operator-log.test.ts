import { Cause, FiberId, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { failureFields, formatOperatorLine } from "./operator-log.js";

const MARKER = "MARKER-3c9e";

const keysOf = (line: string): string[] =>
  Object.keys(
    Schema.decodeUnknownSync(Schema.Record({ key: Schema.String, value: Schema.Unknown }))(
      JSON.parse(line),
    ),
  );

describe("formatOperatorLine", () => {
  it("CONTRACT: carries allowlisted fields only, whatever the object holds", () => {
    // A variable, not a literal: TypeScript checks excess properties only on
    // literals, which is exactly the gap a careless caller would fall through.
    const smuggled = {
      event: "tool_failed" as const,
      tool: "remember_fact",
      errorTag: "ParseError",
      arguments: { statement: MARKER },
      body: MARKER,
      authorization: `Bearer ${MARKER}`,
    };
    const line = formatOperatorLine(smuggled);
    expect(line).not.toContain(MARKER);
    expect(keysOf(line)).toEqual(["event", "tool", "errorTag"]);
  });

  it("names a tool only when it is one of the six; a client-chosen name becomes unknown", () => {
    expect(formatOperatorLine({ event: "tool_failed", tool: "recall_facts" })).toContain(
      '"tool":"recall_facts"',
    );
    expect(formatOperatorLine({ event: "tool_failed", tool: MARKER })).toBe(
      '{"event":"tool_failed","tool":"unknown"}',
    );
  });

  it("bounds a client-chosen Origin", () => {
    const line = formatOperatorLine({ event: "request", origin: "x".repeat(500) });
    expect(line).toContain(`"origin":"${"x".repeat(200)}…"`);
  });

  it("CONTRACT: carries detail on startup_failed only, the one free-text field", () => {
    for (const event of ["request", "tool_failed", "listening"] as const) {
      // A variable, as above: the type alone would not stop this object.
      const fields = { event, errorTag: "ParseError", detail: MARKER };
      expect(formatOperatorLine(fields)).not.toContain(MARKER);
    }
    expect(formatOperatorLine({ event: "startup_failed", detail: "LONTAR_DATABASE_URL" })).toBe(
      '{"event":"startup_failed","detail":"LONTAR_DATABASE_URL"}',
    );
  });

  it("keeps numbers as numbers", () => {
    expect(formatOperatorLine({ event: "request", status: 401, durationMs: 3 })).toBe(
      '{"event":"request","durationMs":3,"status":401}',
    );
  });
});

describe("failureFields", () => {
  it("reports a SqlError's SQLSTATE and constraint, never its messages", () => {
    const sqlError = {
      _tag: "SqlError",
      message: "Failed to execute statement",
      cause: {
        code: "23503",
        constraint: "fact_space_id_fkey",
        message: `insert violates ${MARKER}`,
        detail: `Key (space_id)=(${MARKER})`,
      },
    };
    const fields = failureFields(Cause.fail(sqlError));
    expect(fields).toEqual({
      errorTag: "SqlError",
      sqlstate: "23503",
      constraint: "fact_space_id_fkey",
    });
    expect(JSON.stringify(fields)).not.toContain(MARKER);
  });

  it("reports a tagged failure by its tag alone", () => {
    expect(failureFields(Cause.fail({ _tag: "ParseError", message: MARKER }))).toEqual({
      errorTag: "ParseError",
    });
  });

  it("names untagged failures, defects and interruptions without describing them", () => {
    expect(failureFields(Cause.fail(MARKER))).toEqual({ errorTag: "UntaggedFailure" });
    expect(failureFields(Cause.die(new Error(MARKER)))).toEqual({ errorTag: "Defect" });
    expect(failureFields(Cause.interrupt(FiberId.none))).toEqual({ errorTag: "Interrupted" });
  });
});
