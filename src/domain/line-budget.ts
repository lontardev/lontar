/**
 * How a line counts against a character budget. `recall_facts` and the
 * session-start render both cut their lines with these, so they count alike.
 */

/** A line and the newline that joins it to the next. */
export const lineCost = (line: string): number => 1 + line.length;

/** The lines before the first one that would push them past `room`. */
export const linesThatFit = (lines: readonly string[], room: number): readonly string[] => {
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
