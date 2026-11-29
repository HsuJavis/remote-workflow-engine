// agent() structured output + author system prompt.
//
// `opts.schema` is enforced the way the Claude CLI enforces `outputFormat`: the agent is given a
// `StructuredOutput` tool whose input schema IS the author's schema and must end by calling it; the
// author's prompt is dispatched unchanged (no schema text, no retry nudge). `opts.systemPrompt` is the
// author's own system prompt, handed to the harness as-is.
//
// Mock policy (unit): the third-party SDK module (vi.mock) and the model provider's HTTP endpoint
// (an injected fetch) are the only fakes; executor, gateways and registration scan are real.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AgentOpts, HarnessDescriptor } from '../../src/types.js';
import { AgentExecutor } from '../../src/agent-executor.js';
import { RunGuard } from '../../src/run-guard.js';
import type { GatewayClient, GatewayResult } from '../../src/gateway/client.js';
import { defaultRunParams } from '../../src/params/resolve.js';
import { piSystemPrompt, PI_DEFAULT_SYSTEM_PROMPT, PI_STRUCTURED_OUTPUT_INSTRUCTION } from '../../src/gateway/pi-gateway-client.js';
import { LOCKED_KEYS } from '../../src/params/contract.js';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));

const SCHEMA = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] };

function req(agentId: string, opts: AgentOpts = {}) {
  return {
    runId: 'run-1', agentId, prompt: 'judge the thing', opts,
    workspace: '/tmp/ws', signal: new AbortController().signal, runParams: defaultRunParams(undefined),
  };
}

function recordingGateway(results: GatewayResult[]): GatewayClient & { prompts: string[]; opts: AgentOpts[] } {
  const prompts: string[] = [];
  const opts: AgentOpts[] = [];
  let i = 0;
  return {
    prompts, opts,
    invoke: async (r) => { prompts.push(r.prompt); opts.push(r.opts); return results[Math.min(i++, results.length - 1)]!; },
  };
}

const ok = (extra: Partial<GatewayResult & { ok: true }>): GatewayResult =>
  ({ ok: true, provider: 'anthropic', model: 'm', tokens: { input: 1, output: 1 }, content: '', ...extra }) as GatewayResult;

function executor(gw: GatewayClient): AgentExecutor {
  return new AgentExecutor({ gateway: gw, guard: new RunGuard({ concurrency: 4, budget: { usd: null, tokens: null } } as never) });
}

describe('AgentExecutor — schema is a tool, the prompt is untouched', () => {
  it('dispatches the author prompt byte-for-byte and returns the StructuredOutput value', async () => {
    const gw = recordingGateway([ok({ content: 'prose the model also said', structuredOutput: { value: { verdict: 'pass' } } })]);
    const ex = executor(gw);
    ex.markQueued('a-1');
    const out = await ex.run(req('a-1', { schema: SCHEMA, systemPrompt: 'You are the judge.' }));
    expect(out).toEqual({ kind: 'object', value: { verdict: 'pass' } });
    expect(gw.prompts).toEqual(['judge the thing']);
    // the gateway receives the schema and the system prompt as options, not as prompt text
    expect(gw.opts[0]!.schema).toEqual(SCHEMA);
    expect(gw.opts[0]!.systemPrompt).toBe('You are the judge.');
  });

  it('a reported `missing` is authoritative: JSON in the prose is NOT dug out; re-asks reuse the same prompt, then schema-exhausted', async () => {
    const gw = recordingGateway([ok({ content: '{"verdict":"pass"}', structuredOutput: { missing: 'no StructuredOutput call' } })]);
    const ex = executor(gw);
    ex.markQueued('a-2');
    const out = await ex.run(req('a-2', { schema: SCHEMA }));
    expect(out).toEqual({ kind: 'null' });
    expect(gw.prompts).toEqual(['judge the thing', 'judge the thing', 'judge the thing']);
    const rec = ex.getRecord('a-2');
    expect(rec?.state).toBe('done');
    expect(rec?.schemaExhausted).toBe(true);
  });

  it('a submitted value that fails the schema is still rejected by the engine (validated twice, trusted never)', async () => {
    const gw = recordingGateway([ok({ structuredOutput: { value: { verdict: 7 } } }), ok({ structuredOutput: { value: { verdict: 'ok' } } })]);
    const ex = executor(gw);
    ex.markQueued('a-3');
    const out = await ex.run(req('a-3', { schema: SCHEMA }));
    expect(out).toEqual({ kind: 'object', value: { verdict: 'ok' } });
    expect(gw.prompts).toHaveLength(2);
  });

  it('a gateway with no StructuredOutput tool (no report) falls back to the final text as JSON', async () => {
    const gw = recordingGateway([ok({ content: '{"verdict":"pass"}' })]);
    const ex = executor(gw);
    ex.markQueued('a-4');
    expect(await ex.run(req('a-4', { schema: SCHEMA }))).toEqual({ kind: 'object', value: { verdict: 'pass' } });
  });

  it('no schema: final text, single attempt', async () => {
    const gw = recordingGateway([ok({ content: 'hello' })]);
    const ex = executor(gw);
    ex.markQueued('a-5');
    expect(await ex.run(req('a-5', {}))).toEqual({ kind: 'text', value: 'hello' });
  });

  for (const [name, schema] of [
    ['boolean true', true],
    ['array root', { type: 'array', items: { type: 'string' } }],
    ['root without type', { properties: { a: { type: 'string' } } }],
  ] as const) {
    it(`a non-object root schema (${name}) is refused INVALID_SCHEMA before dispatch`, async () => {
      const gw = recordingGateway([ok({})]);
      const ex = executor(gw);
      ex.markQueued('a-6');
      await expect(ex.run(req('a-6', { schema: schema as unknown as object }))).rejects.toMatchObject({ code: 'INVALID_SCHEMA' });
      expect(gw.prompts).toEqual([]);
      expect(ex.getRecord('a-6')?.state).toBe('failed');
    });
  }
});

describe('SDK gateway — outputFormat + systemPrompt', () => {
  beforeEach(() => queryMock.mockReset());

  async function invoke(opts: AgentOpts, messages: unknown[]) {
    queryMock.mockImplementation(() => (async function* () { for (const m of messages) yield m; })());
    const { ClaudeAgentSdkGatewayClient } = await import('../../src/gateway/claude-agent-sdk-client.js');
    const client = new ClaudeAgentSdkGatewayClient({ baseUrl: 'http://127.0.0.1:4000', confinementPosture: 'unconfined' } as any);
    const descriptors: HarnessDescriptor[] = [];
    const result = await client.invoke({
      prompt: 'judge the thing', opts: { allowedTools: ['Read'], ...opts }, runId: 'run-1', agentId: 'agent-1',
      workspace: '/var/lib/rwe-data/workflows/wf/runs/run-1', onHarness: async (h) => { descriptors.push(h); },
    });
    return { result, options: queryMock.mock.calls[0]?.[0]?.options, prompt: queryMock.mock.calls[0]?.[0]?.prompt };
  }

  const usage = { input_tokens: 1, output_tokens: 1 };

  it('schema -> options.outputFormat; structured_output -> structuredOutput.value; prompt unchanged', async () => {
    const { result, options, prompt } = await invoke({ schema: SCHEMA, systemPrompt: 'You are the judge.' }, [
      { type: 'result', subtype: 'success', is_error: false, result: '{"verdict":"pass"}', structured_output: { verdict: 'pass' }, usage },
    ]);
    expect(prompt).toBe('judge the thing');
    expect(options.outputFormat).toEqual({ type: 'json_schema', schema: SCHEMA });
    expect(options.systemPrompt).toBe('You are the judge.');
    expect(result).toMatchObject({ ok: true, structuredOutput: { value: { verdict: 'pass' } } });
  });

  it('success without structured_output (the model answered in prose) -> missing, never parsed from result', async () => {
    const { result } = await invoke({ schema: SCHEMA }, [
      { type: 'result', subtype: 'success', is_error: false, result: 'I cannot satisfy that. {"verdict":"pass"}', usage },
    ]);
    expect(result.ok).toBe(true);
    expect((result as { structuredOutput?: unknown }).structuredOutput).toMatchObject({ missing: expect.any(String) });
  });

  it('error_max_structured_output_retries is a schema outcome (ok + missing), not a gateway failure', async () => {
    const { result } = await invoke({ schema: SCHEMA }, [
      { type: 'result', subtype: 'error_max_structured_output_retries', is_error: true, errors: ['bad input'], usage },
    ]);
    expect(result).toMatchObject({ ok: true, structuredOutput: { missing: expect.stringContaining('error_max_structured_output_retries') } });
  });

  it('no schema / no systemPrompt -> neither option is set and no structuredOutput is reported', async () => {
    const { result, options } = await invoke({}, [{ type: 'result', subtype: 'success', is_error: false, result: 'hi', usage }]);
    expect(options.outputFormat).toBeUndefined();
    expect(options.systemPrompt).toBeUndefined();
    expect((result as { structuredOutput?: unknown }).structuredOutput).toBeUndefined();
  });

  it('the workspace PreToolUse hook lets StructuredOutput through even when its input has a path-named field', async () => {
    const { options } = await invoke({ schema: SCHEMA }, [{ type: 'result', subtype: 'success', is_error: false, result: '', usage }]);
    const hook = options.hooks.PreToolUse[0].hooks[0];
    const out = await hook({ hook_event_name: 'PreToolUse', tool_name: 'StructuredOutput', tool_input: { path: '/etc/passwd', file_path: '/etc/shadow' } }, 'id', {});
    expect(JSON.stringify(out)).not.toContain('deny');
    const read = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/etc/shadow' } }, 'id', {});
    expect(JSON.stringify(read)).toContain('deny');
  });
});

describe('pi gateway — system prompt', () => {
  it("author's systemPrompt replaces the default; schema appends the StructuredOutput instruction to the SYSTEM prompt", () => {
    expect(piSystemPrompt({})).toBe(PI_DEFAULT_SYSTEM_PROMPT);
    expect(piSystemPrompt({ systemPrompt: 'You are the judge.' })).toBe('You are the judge.');
    expect(piSystemPrompt({ systemPrompt: 'You are the judge.', schema: SCHEMA })).toBe(`You are the judge.\n\n${PI_STRUCTURED_OUTPUT_INSTRUCTION}`);
  });
});

describe('direct-fetch gateway — forced tool call', () => {
  it('anthropic: schema becomes a forced StructuredOutput tool, systemPrompt becomes `system`; the tool_use input comes back', async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({
        content: [{ type: 'tool_use', name: 'StructuredOutput', input: { verdict: 'pass' } }],
        usage: { input_tokens: 3, output_tokens: 2 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const prev = process.env['ANTHROPIC_API_KEY'];
    process.env['ANTHROPIC_API_KEY'] = 'test-key';
    try {
      const { LiteLLMGatewayClient } = await import('../../src/gateway/client.js');
      const client = new LiteLLMGatewayClient({ timeoutMs: 5000, retries: 0, useLiteLLMProxy: false, fetchImpl } as any);
      const result = await client.invoke({ prompt: 'judge the thing', opts: { model: 'anthropic/claude-x', schema: SCHEMA, systemPrompt: 'You are the judge.' }, runId: 'r', agentId: 'a' });
      expect(result).toMatchObject({ ok: true, structuredOutput: { value: { verdict: 'pass' } } });
      expect(bodies[0].messages).toEqual([{ role: 'user', content: 'judge the thing' }]);
      expect(bodies[0].system).toBe('You are the judge.');
      expect(bodies[0].tools[0]).toMatchObject({ name: 'StructuredOutput', input_schema: SCHEMA });
      expect(bodies[0].tool_choice).toEqual({ type: 'tool', name: 'StructuredOutput' });
    } finally {
      if (prev === undefined) delete process.env['ANTHROPIC_API_KEY']; else process.env['ANTHROPIC_API_KEY'] = prev;
    }
  });
});

describe('contract — systemPrompt is author-locked', () => {
  it('LOCKED_KEYS names systemPrompt', () => {
    expect(LOCKED_KEYS).toContain('systemPrompt');
  });
});
