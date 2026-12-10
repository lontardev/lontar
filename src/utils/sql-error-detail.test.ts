import { describe, expect, it } from "vitest";
import { sqlErrorDetail } from "./sql-error-detail.js";

const nothing = { sqlstate: undefined, constraint: undefined };

describe("sqlErrorDetail", () => {
  it("reads the SQLSTATE and constraint from a driver error in cause", () => {
    const error = { cause: { code: "23505", constraint: "access_token_live_name" } };
    expect(sqlErrorDetail(error)).toEqual({
      sqlstate: "23505",
      constraint: "access_token_live_name",
    });
  });

  it.each([
    ["null", null],
    ["a string", "x"],
    ["an error without a cause", new Error("boom")],
    ["a cause that is not an object", { cause: "s" }],
    ["a code that is not a string", { cause: { code: 23505 } }],
  ])("yields nothing for %s", (_label, error) => {
    expect(sqlErrorDetail(error)).toEqual(nothing);
  });

  it("does not report a Node system error code as a SQLSTATE", () => {
    expect(sqlErrorDetail({ cause: { code: "ECONNREFUSED" } })).toEqual(nothing);
  });

  it.each(["EPIPE", "EPERM", "EBUSY"])(
    "does not report the five-letter errno %s as a SQLSTATE, though it has the shape",
    (code) => {
      expect(sqlErrorDetail({ cause: { code } })).toEqual(nothing);
    },
  );
});
