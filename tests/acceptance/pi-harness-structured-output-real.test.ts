// Real-tier evidence for agent()'s `schema` on the pi harness: a REAL PiGatewayClient dispatch
// through a REAL spawned pi child to a REAL local Ollama (qwen2.5:7b). The model uses a file tool,
// then must finish by calling the StructuredOutput tool; the author's system prompt reaches the
// session. Gated exactly like the other pi real-tier tests (RWE_PI_REAL_TESTS=1 + host checks).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiGatewayClient } from '../../src/gateway/pi-gateway-client.js';
import { piRealTestsEnabled, ollamaReachable, ollamaModelPulled } from '../helpers/pi-real-gate.js';

const MODEL_TAG = 'qwen2.5:7b';
const RUN = piRealTestsEnabled() && ollamaReachable() && ollamaModelPulled(MODEL_TAG);
const WHY_NOT = ` [UNVERIFIED here: needs RWE_PI_REAL_TESTS=1, a real local Ollama at localhost:11434, and ${MODEL_TAG} pulled]`;

const SCHEMA = {
  type: 'object',
  properties: { secret: { type: 'string' }, words: { type: 'integer' } },
  required: ['secret', 'words'],
};

describe('pi harness — StructuredOutput tool, real ollama', () => {
  it.skipIf(!RUN)('reads a file with a tool, then answers through StructuredOutput; the prompt is dispatched unchanged' + WHY_NOT, async () => {
    const ws = mkdtempSync(join(tmpdir(), 'rwe-pi-so-'));
    try {
      writeFileSync(join(ws, 'note.txt'), 'The secret word is PELICAN.\n');
      const gw = new PiGatewayClient({ ollamaBaseUrl: 'http://localhost:11434', timeoutMs: 120_000 });
      const prompts: string[] = [];
      const toolCalls: string[] = [];
      const prompt = 'Read the file note.txt, then report the secret word it contains and how many words the file has.';
      const result = await gw.invoke({
        prompt,
        opts: { model: 'ollama/qwen2.5:7b', allowedTools: ['Read'], schema: SCHEMA, systemPrompt: 'You are a precise file inspector.' },
        runId: 'real-so', agentId: 'real-so-1', workspace: ws,
        onHarness: async (h) => { prompts.push(h.prompt); },
        onEvent: (ev) => { if (ev.kind === 'tool_call') toolCalls.push(String((ev.data as { name?: string }).name ?? JSON.stringify(ev.data))); },
      });
      expect(prompts).toEqual([prompt]);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.structuredOutput).toBeDefined();
        expect('value' in result.structuredOutput!).toBe(true);
        const v = (result.structuredOutput as { value: { secret: string; words: number } }).value;
        expect(v.secret.toUpperCase()).toContain('PELICAN');
        expect(typeof v.words).toBe('number');
      }
      expect(toolCalls.join(' ')).toMatch(/read/i);
      expect(toolCalls.join(' ')).toContain('StructuredOutput');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  }, 240_000);
});
