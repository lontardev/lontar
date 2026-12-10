import { Schema } from "effect";

/** The `result` of an MCP `tools/call` reply, as the wire carries it. */
export const ToolResult = Schema.Struct({
  content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
  isError: Schema.optional(Schema.Boolean),
});

/** The first text block and the error flag: all any test here asserts on. */
export const toolText = (result: typeof ToolResult.Type): { text: string; isError: boolean } => ({
  text: result.content[0]?.text ?? "",
  isError: result.isError === true,
});

/** Decodes an untrusted `tools/call` result, then reads its text and error flag. */
export const decodeToolResult = (raw: unknown): { text: string; isError: boolean } =>
  toolText(Schema.decodeUnknownSync(ToolResult)(raw));
