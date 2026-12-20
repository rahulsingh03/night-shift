import type { ToolExecutionContext } from "@future-agi/omega-core";

/** A stand-in context for calling a tool's execute() directly in a unit test, with no live run. */
const STUB_CONTEXT = {} as unknown as ToolExecutionContext;

/** Calls a tool's execute() the way the runtime would, without needing a full ToolExecutionContext. */
export async function callTool<TInput, TOutput>(
  toolDef: { execute(input: TInput, context: ToolExecutionContext): Promise<TOutput> | TOutput },
  input: TInput
): Promise<TOutput> {
  return toolDef.execute(input, STUB_CONTEXT);
}
