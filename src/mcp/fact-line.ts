import type { FactRow } from "../services/fact-store.js";

/** The owning-project tag the reading rule explains; shared by both fact lines. */
const subjectTag = (f: FactRow): string => (f.subject === null ? "" : ` [${f.subject}]`);

/**
 * One fact as the model sees it in `recall_facts` and `lontar recall`, with the
 * id that `revise_fact` and `forget` need. Its own module so `tools.ts` and
 * `session-start.ts` can render facts without importing each other. `source_ref`
 * is left out: it would add a client tool-use id to every line, and only
 * machine output (`lontar export`, `lontar recall --format json`) shows it
 * (plan 2026-11-14-reading-rule-precedence-and-source-ref, decision 2).
 */
export const renderFactLine = (f: FactRow): string =>
  `- ${f.statement}${subjectTag(f)} (id=${f.id}, since=${f.validFrom.toISOString()}, source=${f.source})`;

/**
 * The session-start variant of a fact line: it drops `id` and `source`, because
 * `revise_fact` and `forget` read ids through `recall_facts` (memory-organization
 * spec §4.3), and cuts `since` to its UTC date.
 */
export const renderSessionFactLine = (f: FactRow): string =>
  `- ${f.statement}${subjectTag(f)} (since=${f.validFrom.toISOString().slice(0, 10)})`;
