// `keepSession` + `schema` on the pi harness: each turn of a kept conversation needs its own
// StructuredOutput submission, and the system prompt / StructuredOutput tool fixed at the opening
// turn are part of what a later call must match. Real children against a fake OpenRouter.
import { describe, it, expect, afterEach } from 'vitest';
import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { PiGatewayClient } from '../../src/gateway/pi-gateway-client.js';
import type { EngineEvent } from '../../src/event-log.js';
import type { AgentOpts } from '../../src/types.js';

const SCHEMA = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] };

interface Fake { server: HttpServer; port: number; bodies: string[] }

/** A request whose LAST user message contains TOOL calls StructuredOutput with verdict `v<n>`
 *  (n = request number); any other request answers in plain text. */
function startServer(): Promise<Fake> {
  const fake: Fake = { server: undefined as unknown as HttpServer, port: 0, bodies: [] };
  return new Promise((resolve) => {
    fake.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        fake.bodies.push(body);
        const n = fake.bodies.length;
        const messages = (JSON.parse(body) as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [];
        const last = messages.at(-1);
        const lastUserCallsTool = last?.role === 'user' && JSON.stringify(last.content).includes('TOOL');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (o: object): void => { res.write(`data: ${JSON.stringify(o)}\n\n`); };
        const base = { id: `r${n}`, object: 'chat.completion.chunk', created: 1, model: 'm' };
        const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 };
        if (lastUserCallsTool) {
          chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name: 'StructuredOutput', arguments: JSON.stringify({ verdict: `v${n}` }) } }] }, finish_reason: null }] });
          chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage });
        } else {
          chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: `TEXT-${n}` }, finish_reason: null }] });
          chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage });
        }
        res.end('data: [DONE]\n\n');
      });
    });
    fake.server.listen(0, '127.0.0.1', () => {
      const addr = fake.server.address();
      fake.port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve(fake);
    });
  });
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function setup() {
  const fake = await startServer();
  cleanup.push(() => new Promise((r) => fake.server.close(() => r())));
  const ws = mkdtempSync(join(tmpdir(), 'rwe-pi-keep-so-'));
  cleanup.push(() => rmSync(ws, { recursive: true, force: true }));
  let spawned = 0;
  const spawnSpy = ((cmd: string, args: readonly string[], opts: unknown) => { spawned++; return spawn(cmd, args, opts as never); }) as unknown as typeof spawn;
  const events: EngineEvent[] = [];
  const gw = new PiGatewayClient({
    secretSource: { resolve: () => 'fake-key' }, timeoutMs: 30_000, retries: 0,
    openrouterBaseUrl: `http://127.0.0.1:${fake.port}/api/v1`, spawnChild: spawnSpy,
  });
  gw.bindEventSink((e) => events.push(e));
  cleanup.push(() => gw.stop());
  const call = (prompt: string, extra: Partial<AgentOpts> = {}) => gw.invoke({
    prompt,
    opts: { model: 'openrouter/openai/gpt-4.1', allowedTools: [], label: 'judge', keepSession: true, schema: SCHEMA, ...extra },
    runId: 'run-1', agentId: `a-${prompt.slice(0, 12)}`, workspace: ws,
    caps: { reasoning: false, tools: true, source: 'upstream' },
  });
  const outcomes = () => events
    .filter((e): e is Extract<EngineEvent, { kind: 'agent.pi_session' }> => e.kind === 'agent.pi_session')
    .map((e) => e.outcome);
  return { fake, call, outcomes, spawnedCount: () => spawned };
}

describe('pi keepSession with a schema', () => {
  it('every turn returns its OWN StructuredOutput submission', async () => {
    const t = await setup();
    const first = await t.call('FIRST TOOL');
    const second = await t.call('SECOND TOOL');
    expect(first.ok && first.structuredOutput).toEqual({ value: { verdict: 'v1' } });
    expect(second.ok && second.structuredOutput).toEqual({ value: { verdict: 'v2' } });
    expect(t.spawnedCount()).toBe(1);
    expect(t.outcomes()).toEqual(['opened', 'continued']);
    expect(t.fake.bodies[1]).toContain('FIRST TOOL'); // the conversation really carried on
  }, 60_000);

  it('a later turn that never calls the tool reports missing, not the earlier turn\'s value', async () => {
    const t = await setup();
    const first = await t.call('FIRST TOOL');
    expect(first.ok && first.structuredOutput).toEqual({ value: { verdict: 'v1' } });
    const second = await t.call('SECOND plain');
    expect(second.ok).toBe(true);
    expect(second.ok && second.structuredOutput).toMatchObject({ missing: expect.stringContaining('StructuredOutput') });
    expect(t.fake.bodies).toHaveLength(4); // turn 1, then turn 2's prompt + two reminders
  }, 60_000);

  it('a different systemPrompt or schema does not continue the conversation', async () => {
    const t = await setup();
    await t.call('FIRST TOOL', { systemPrompt: 'You are judge A.' });
    await t.call('SECOND TOOL', { systemPrompt: 'You are judge B.' });
    await t.call('THIRD TOOL', { systemPrompt: 'You are judge B.', schema: { ...SCHEMA, properties: { verdict: { type: 'string' }, note: { type: 'string' } } } });
    expect(t.spawnedCount()).toBe(3);
    expect(t.outcomes()).toEqual(['opened', 'dropped', 'opened', 'dropped', 'opened']);
    expect(t.fake.bodies[1]).not.toContain('FIRST TOOL');
    expect(t.fake.bodies[1]).toContain('You are judge B.');
  }, 60_000);
});
