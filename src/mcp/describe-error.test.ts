import { Schema } from "effect";
import { SqlError } from "@effect/sql/SqlError";
import { describe, expect, it } from "vitest";
import { FactNotFound } from "../errors/app-error.js";
import { describeError } from "./describe-error.js";

describe("describeError", () => {
  it("renders a decode failure as readable argument feedback", () => {
    const parseError = Schema.decodeUnknownEither(Schema.Struct({ a: Schema.String }))({});
    if (parseError._tag !== "Left") {
      throw new Error("fixture must produce a ParseError");
    }
    expect(describeError(parseError.left).toLowerCase()).toContain("invalid arguments");
  });

  it("CONTRACT: surfaces SqlError's SQLSTATE and constraint, not just its fixed literal message", () => {
    // @effect/sql hardcodes `message` to "Failed to execute statement" for EVERY
    // statement failure, so without the cause an FK violation, a CHECK violation
    // and a permission error are indistinguishable to the model. The cause's own
    // `code` and `constraint` are what tell them apart.
    const pgError = Object.assign(
      new Error(
        'insert or update on table "usage_event" violates foreign key constraint "usage_event_space_id_fkey"',
      ),
      { code: "23503", constraint: "usage_event_space_id_fkey" },
    );
    const rendered = describeError(
      new SqlError({ cause: pgError, message: "Failed to execute statement" }),
    );

    expect(rendered).toBe(
      "SqlError: Failed to execute statement — SQLSTATE 23503, constraint usage_event_space_id_fkey",
    );
  });

  it("CONTRACT: never renders the Postgres message, which quotes row values", () => {
    // Postgres quotes values in its message and detail (`Key (name)=(claude-ai)
    // already exists`); over HTTP the model's text reaches a third-party client,
    // so only the SQLSTATE and the constraint name may leave (spec section 6).
    const pgError = Object.assign(new Error("Key (name)=(MARKER-a81f) is duplicated"), {
      code: "23505",
      constraint: "access_token_name_live_idx",
      detail: "Key (name)=(MARKER-a81f)",
    });
    const rendered = describeError(
      new SqlError({ cause: pgError, message: "Failed to execute statement" }),
    );

    expect(rendered).not.toContain("MARKER-a81f");
    expect(rendered).not.toContain("Key (");
    expect(rendered).toContain("23505");
    expect(rendered).toContain("access_token_name_live_idx");
  });

  it("renders the SQLSTATE alone when the cause names no constraint", () => {
    const pgError = Object.assign(new Error("permission denied for table fact"), {
      code: "42501",
    });
    expect(
      describeError(new SqlError({ cause: pgError, message: "Failed to execute statement" })),
    ).toBe("SqlError: Failed to execute statement — SQLSTATE 42501");
  });

  it("falls back to the tag and fixed message when a SqlError cause carries neither part", () => {
    expect(describeError(new SqlError({ cause: "", message: "Connection error" }))).toBe(
      "SqlError: Connection error",
    );
    // A connection failure's code is a Node errno, not a SQLSTATE.
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });
    expect(describeError(new SqlError({ cause: refused, message: "Connection error" }))).toBe(
      "SqlError: Connection error",
    );
  });

  it("renders an ordinary tagged domain error as tag and message", () => {
    expect(describeError(new FactNotFound({ id: "abc" }))).toBe(
      "FactNotFound: no fact with id abc",
    );
  });

  it("renders a tagged error with no message using its tag", () => {
    expect(describeError({ _tag: "Weird" })).toBe("Weird: Weird");
  });

  it("CONTRACT: does not blame the caller for an untagged, server-side failure", () => {
    // "Invalid arguments" here would send the model retrying with different
    // arguments forever against a fault no argument can fix.
    const rendered = describeError(new Error('space "x" still holds 3 fact(s)'));
    expect(rendered).toContain("Unexpected error");
    expect(rendered.toLowerCase()).not.toContain("invalid arguments");
  });
});
