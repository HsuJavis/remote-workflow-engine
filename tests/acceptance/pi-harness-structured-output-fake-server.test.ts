// agent()'s `schema` on the pi harness, against a recording fake OpenRouter (OpenAI-shaped SSE).
// A REAL PiGatewayClient spawns a REAL pi child; only the model provider's HTTP endpoint is fake.
//  1. the request carries a `StructuredOutput` tool whose parameters are the author's schema, the
//     author's systemPrompt plus the StructuredOutput instruction as the system message, and the
//     author's prompt unchanged as the user message;
//  2. a model that only ever answers in text gets exactly two in-session reminder turns, then the
//     result reports `missing`;
//  3. a model that calls StructuredOutput ends the session with that value, no reminder sent.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiGatewayClient, PI_STRUCTURED_OUTPUT_INSTRUCTION } from '../../src/gateway/pi-gateway-client.js';

const SCHEMA = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] };

type Mode = 'text' | 'tool';

function sse(res: import('node:http').ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function startFake(): Promise<{ server: HttpServer; port: number; bodies: any[]; setMode: (m: Mode) => void }> {
  const bodies: any[] = [];
  let mode: Mode = 'text';
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        bodies.push(body);
        const id = `chatcmpl-${bodies.length}`;
        const created = Math.floor(Date.now() / 1000);
        const base = { id, object: 'chat.completion.chunk', created, model: 'fake-model' };
        const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
        // In 'tool' mode the first turn calls StructuredOutput; any later turn (there should be none)
        // answers in text so a stray extra request is visible in `bodies`.
        if (mode === 'tool' && bodies.length === 1) {
          sse(res, [
            { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'StructuredOutput', arguments: '{"verdict":"pass"}' } }] }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage },
          ]);
          return;
        }
        sse(res, [
          { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'The verdict is pass.' }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
        ]);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0, bodies, setMode: (m) => { mode = m; } });
    });
  });
}

describe('pi harness — StructuredOutput via a recording fake OpenRouter', () => {
  let fake: Awaited<ReturnType<typeof startFake>>;
  let ws: string;

  beforeAll(async () => {
    fake = await startFake();
    ws = mkdtempSync(join(tmpdir(), 'rwe-pi-so-fake-'));
  });
  afterAll(async () => {
    await new Promise((r) => fake.server.close(() => r(undefined)));
    rmSync(ws, { recursive: true, force: true });
  });

  function client(): PiGatewayClient {
    return new PiGatewayClient({
      secretSource: { resolve: (name: string) => (name === 'OPENROUTER_API_KEY' ? 'fake-key-not-real' : undefined) },
      timeoutMs: 20_000,
      retries: 0,
      openrouterBaseUrl: `http://127.0.0.1:${fake.port}/api/v1`,
    } as never);
  }

  const toolNames = (b: any): string[] => (b.tools ?? []).map((t: any) => t.function?.name ?? t.name);
  const userTexts = (b: any): string[] => (b.messages ?? [])
    .filter((m: any) => m.role === 'user')
    .map((m: any) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((c: any) => c.text ?? '').join('')));

  it('text-only model: tool + system text on the wire, prompt unchanged, exactly two reminders, then missing', async () => {
    fake.bodies.length = 0;
    fake.setMode('text');
    const result = await client().invoke({
      prompt: 'judge the thing',
      opts: { model: 'openrouter/openai/gpt-4.1', allowedTools: [], schema: SCHEMA, systemPrompt: 'You are the judge.' },
      runId: 'so-r1', agentId: 'so-a1', workspace: ws,
    });

    expect(fake.bodies).toHaveLength(3); // the prompt + two reminders, nothing more
    const first = fake.bodies[0];
    expect(toolNames(first)).toEqual(['StructuredOutput']);
    const tool = first.tools.find((t: any) => (t.function?.name ?? t.name) === 'StructuredOutput');
    expect(tool.function.parameters).toMatchObject(SCHEMA);
    const system = first.messages.find((m: any) => m.role === 'system' || m.role === 'developer');
    const systemText = typeof system.content === 'string' ? system.content : system.content.map((c: any) => c.text).join('');
    // the author's text leads; pi itself appends its environment context (a `<cwd>` block) after it
    expect(systemText.startsWith(`You are the judge.\n\n${PI_STRUCTURED_OUTPUT_INSTRUCTION}`)).toBe(true);
    expect(userTexts(first)).toEqual(['judge the thing']);
    // reminders are separate, engine-authored user turns — the author's prompt is never edited
    expect(userTexts(fake.bodies[2])[0]).toBe('judge the thing');
    expect(userTexts(fake.bodies[2])).toHaveLength(3);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.structuredOutput).toMatchObject({ missing: expect.stringContaining('StructuredOutput') });
  }, 60_000);

  it('a StructuredOutput call ends the session with its value — no reminder turn, no further request', async () => {
    fake.bodies.length = 0;
    fake.setMode('tool');
    const result = await client().invoke({
      prompt: 'judge the thing',
      opts: { model: 'openrouter/openai/gpt-4.1', allowedTools: [], schema: SCHEMA },
      runId: 'so-r2', agentId: 'so-a2', workspace: ws,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.structuredOutput).toEqual({ value: { verdict: 'pass' } });
    expect(fake.bodies).toHaveLength(1);
  }, 60_000);

  it('no schema: no StructuredOutput tool, no instruction, default system prompt', async () => {
    fake.bodies.length = 0;
    fake.setMode('text');
    const result = await client().invoke({
      prompt: 'hi', opts: { model: 'openrouter/openai/gpt-4.1', allowedTools: [] }, runId: 'so-r3', agentId: 'so-a3', workspace: ws,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.structuredOutput).toBeUndefined();
    expect(fake.bodies).toHaveLength(1);
    expect(toolNames(fake.bodies[0])).toEqual([]);
    expect(JSON.stringify(fake.bodies[0].messages)).not.toContain('StructuredOutput');
  }, 60_000);
});
