/** What a fact line prints. `FactRow` satisfies it; `domain/` imports no service. */
export interface FactLineFields {
  readonly id: string;
  readonly statement: string;
  readonly subject: string | null;
  readonly validFrom: Date;
  readonly source: string;
}

/** The owning-project tag the reading rule explains; shared by both fact lines. */
const subjectTag = (f: FactLineFields): string => (f.subject === null ? "" : ` [${f.subject}]`);

/**
 * One fact as the model sees it in `recall_facts` and `lontar recall`, with the
 * id that `revise_fact` and `forget` need. In `domain/` so that `recallFacts`
 * can measure the line it caps without importing from `mcp/`. `source_ref`
 * is left out: it would add a client tool-use id to every line, and only
 * machine output (`lontar export`, `lontar recall --format json`) shows it
 * (plan 2026-11-14-reading-rule-precedence-and-source-ref, decision 2).
 */
export const renderFactLine = (f: FactLineFields): string =>
  `- ${f.statement}${subjectTag(f)} (id=${f.id}, since=${f.validFrom.toISOString()}, source=${f.source})`;

/**
 * The session-start variant of a fact line: it drops `id` and `source`, because
 * `revise_fact` and `forget` read ids through `recall_facts` (memory-organization
 * spec §4.3), and cuts `since` to its UTC date.
 */
export const renderSessionFactLine = (f: FactLineFields): string =>
  `- ${f.statement}${subjectTag(f)} (since=${f.validFrom.toISOString().slice(0, 10)})`;
