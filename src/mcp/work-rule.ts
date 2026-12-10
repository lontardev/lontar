/**
 * The wall around employer and client work (memory-organization spec §5.1, §7.1).
 * The `personal` space reaches every client and Hermes's model providers, so work
 * content saved there would leave the work's own folder. It travels in
 * SERVER_INSTRUCTIONS, and `skills/remember/SKILL.md` holds a verbatim copy
 * that `packaging.test.ts` pins to this constant.
 */
export const WORK_RULE =
  "Never save anything about an employer's or client's work from a session that is not in that work's own folder; tell the user instead.";
