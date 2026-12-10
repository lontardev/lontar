import { describe, expect, it } from "vitest";
import { READING_RULE } from "./reading-rule.js";
import { SERVER_INSTRUCTIONS } from "./server.js";
import { WORK_RULE } from "./work-rule.js";

describe("SERVER_INSTRUCTIONS", () => {
  it("CONTRACT: server instructions carry the reading rule and the subject rule", () => {
    expect(SERVER_INSTRUCTIONS).toContain(READING_RULE);
    expect(SERVER_INSTRUCTIONS).toContain(
      "subject to the name of the project that owns the decision, or me",
    );
    expect(SERVER_INSTRUCTIONS).toContain("never a topic name");
    // The sentences that were there before stay intact.
    expect(SERVER_INSTRUCTIONS).toContain(
      "call recall_facts unless its facts are already in your context",
    );
    expect(SERVER_INSTRUCTIONS).toContain(
      "Never store secrets. Never mention or choose a memory space.",
    );
  });

  it("CONTRACT: server instructions carry the work sentence", () => {
    expect(SERVER_INSTRUCTIONS).toContain("employer's or client's work");
    expect(SERVER_INSTRUCTIONS).toContain(WORK_RULE);
  });
});
