import { Option, Schema } from "effect";

/**
 * The `_meta` key under which Claude Code sends the id of the tool use behind a
 * `tools/call`. A live probe of Claude Code 2.1.323 against a plugin-registered
 * HTTP server saw it on every `tools/call` and on no other request.
 */
export const TOOL_USE_ID_KEY = "claudecode/toolUseId";

/**
 * Letters, digits, `_` and `-`, as observed (`toolu_` plus 24 characters), and
 * at most 128 characters: room for a longer future id without admitting
 * unbounded client text.
 */
const ToolUseId = Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]+$/), Schema.maxLength(128));

/**
 * The client's tool-use id, written as `source_ref` on writes so a fact can be
 * traced to the session that saved it. The value is client-supplied: anything
 * outside the bound reads as absent and is stored as NULL, never as a tool
 * error, and it is never logged.
 */
export const clientToolUseId = (
  meta: Readonly<Record<string, unknown>> | undefined,
): string | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ToolUseId)(meta?.[TOOL_USE_ID_KEY]));
