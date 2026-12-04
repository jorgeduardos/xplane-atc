import { z } from 'zod';
import type { ToolCallRecord } from './record';
import type { ToolClass, ToolContext, ToolDefinition, ToolResult, ToolSpec } from './types';

/** Cap on serialized tool output sent back to the model (cost and injection surface). */
export const MAX_TOOL_OUTPUT_CHARS = 6000;
const MAX_ARG_CHARS = 2000;

export type { ToolCallRecord } from './record';

/**
 * Executes model tool calls. Model output is untrusted (CLAUDE.md rule 2):
 * unknown names, oversized or invalid JSON, schema failures and disallowed
 * classes all return an error envelope; nothing throws back into the provider.
 */
export class ToolRouter {
  private readonly tools = new Map<string, ToolSpec>();
  readonly calls: ToolCallRecord[] = [];

  constructor(
    specs: ToolSpec[],
    private readonly ctx: ToolContext,
    private readonly allowed: ReadonlySet<ToolClass> = new Set(['read']),
    /** One line per call for the developer log (name, args, result or refusal reason). */
    private readonly onCall: ((line: string) => void) | null = null,
  ) {
    for (const s of specs) {
      if (this.tools.has(s.name)) throw new Error(`duplicate tool ${s.name}`);
      this.tools.set(s.name, s);
    }
  }

  /** Static list for `session.tools`; only allowed classes are offered. Stable order for caching. */
  definitions(): ToolDefinition[] {
    return [...this.tools.values()]
      .filter((t) => this.allowed.has(t.class))
      .map((t) => {
        const schema = z.toJSONSchema(t.args, { target: 'draft-7', io: 'input' }) as Record<
          string,
          unknown
        >;
        delete schema['$schema'];
        return { type: 'function', name: t.name, description: t.description, parameters: schema };
      });
  }

  /** Returns the JSON string to send as `function_call_output.output`. */
  execute(name: string, argsRaw: string): string {
    const r = this.run(name, argsRaw);
    this.calls.push({
      name: name.slice(0, 64),
      argsRaw: argsRaw.slice(0, 200),
      ok: r.ok,
      errorCode: r.error?.code ?? null,
      atMs: this.ctx.nowMs(),
    });
    if (this.calls.length > 500) this.calls.splice(0, this.calls.length - 500);
    if (this.onCall) {
      const said = (r.data as { say?: unknown } | undefined)?.say;
      const say = typeof said === 'string' ? ` say: "${said}"` : '';
      const res = r.ok ? 'ok' : `${r.error?.code ?? 'error'}: ${r.error?.message ?? ''}`;
      this.onCall(
        `tool ${name.slice(0, 64)}(${argsRaw.slice(0, 200)}) → ${res.slice(0, 400)}${say}`,
      );
    }
    let out = JSON.stringify(r);
    if (out.length > MAX_TOOL_OUTPUT_CHARS)
      out = JSON.stringify(
        this.fail('output_too_large', 'Result too large; ask for something narrower.'),
      );
    return out;
  }

  run(name: string, argsRaw: string): ToolResult {
    const spec = this.tools.get(name);
    if (!spec || !this.allowed.has(spec.class))
      return this.fail('unknown_tool', `No tool named ${JSON.stringify(name.slice(0, 64))}.`);
    if (argsRaw.length > MAX_ARG_CHARS)
      return this.fail('invalid_arguments', 'Arguments too long.');
    let parsed: unknown;
    try {
      parsed = argsRaw.trim() === '' ? {} : JSON.parse(argsRaw);
    } catch {
      return this.fail('invalid_arguments', 'Arguments are not valid JSON.');
    }
    const args = spec.args.safeParse(parsed);
    if (!args.success)
      return this.fail(
        'invalid_arguments',
        args.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; '),
      );
    try {
      return spec.run(args.data, this.ctx);
    } catch (e) {
      return this.fail(
        'internal_error',
        e instanceof Error ? e.message.slice(0, 200) : 'tool failed',
      );
    }
  }

  private fail(code: string, message: string): ToolResult {
    return {
      ok: false,
      error: { code, message },
      meta: { at: new Date(this.ctx.nowMs()).toISOString(), sources: [], units: {} },
    };
  }
}
