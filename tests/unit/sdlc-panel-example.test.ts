// examples/sdlc-panel: an SDLC architecture/design expert panel (one read-only expert per lens, ONE rebuttal round, a
// NON-BINDING moderator) that returns every raw proposal and rebuttal. Real registration validators, no mocks.
// The workflow is REGISTERED by the owner account (main session); this test only validates the source + diagram.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkflowCatalog } from '../../src/workflow-catalog.js';
import { scanAgentCalls } from '../../src/workflow-meta.js';

const DIR = resolve(__dirname, '../../examples');
const script = readFileSync(join(DIR, 'sdlc-panel.workflow.js'), 'utf8');
const mermaid = readFileSync(join(DIR, 'sdlc-panel.mermaid'), 'utf8');

const EXPERTS = ['openrouter/z-ai/glm-5.3-flash', 'openrouter/openai/gpt-6-luna', 'openrouter/anthropic/claude-sonnet-5.5'];
const LABELS = ['expert_1', 'expert_2', 'expert_3', 'rebut_1', 'rebut_2', 'rebut_3', 'moderator'];

describe('examples/sdlc-panel', () => {
  let dir: string;
  let catalog: WorkflowCatalog;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'rwe-panel-')); catalog = new WorkflowCatalog(dir); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('passes real registration validation (params, phases, scan, swimlane diagram)', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-panel', script, mermaid });
    expect(v.labels).toEqual(LABELS);
  });

  it('three experts (three vendors) propose, the same three rebut once, glm-5.3-flash moderates', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-panel', script, mermaid });
    const m = v.labels.map((l) => v.agents[l].model.default);
    expect(m).toEqual([...EXPERTS, ...EXPERTS, 'openrouter/z-ai/glm-5.3-flash']);
  });

  it('every agent has a timeout <= 420000 and the three sequential rounds fit the relay\'s 540s deadline', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-panel', script, mermaid });
    const t = v.labels.map((l) => v.agents[l].timeoutMs.default as number);
    for (const x of t) { expect(x).toBeGreaterThan(0); expect(x).toBeLessThanOrEqual(420000); }
    const worst = Math.max(...t.slice(0, 3)) + Math.max(...t.slice(3, 6)) + t[6]!;
    expect(worst).toBeLessThanOrEqual(480000);
  });

  it('read-only: Read/Grep/Glob only (the moderator none), no bash, no write tool', () => {
    const scan = scanAgentCalls(script);
    expect(scan.violations).toEqual([]);
    expect(scan.calls).toHaveLength(7);
    for (const c of scan.calls) {
      expect(c.bash).toBeUndefined();
      const tools = [...(c.allowedTools as string[])].sort();
      if (c.label === 'moderator') expect(tools).toEqual([]);
      else expect(tools).toEqual(['Glob', 'Grep', 'Read']);
    }
    expect(script).not.toMatch(/Bash|Write|Edit/);
  });

  it('each expert prompt names an explicit file list and a hard tool-call cap', () => {
    expect(script).toMatch(/Read ONLY these workspace files[^]*files/);
    expect(script).toMatch(/HARD LIMIT: at most ' \+ maxCalls \+ ' tool calls/);
    expect(script).toMatch(/args\.files/);
    expect(script).toMatch(/args\.maxCalls/);
  });

  it('lenses come from args and are capped at 3', () => {
    expect(script).toMatch(/args\.lenses/);
    expect(script).toMatch(/\.slice\(0, 3\)/);
  });

  it('the moderator is non-binding and nothing in the script judges: raw proposals and rebuttals are returned', () => {
    expect(script).toMatch(/non_binding: true/);
    expect(script).toMatch(/NON-BINDING/);
    expect(script).not.toMatch(/REJECTED|APPROVED|verdict|consolidat|dedup/i);
    expect(script).toMatch(/proposals: labels\.map[^]*rebuttals: labels\.map[^]*moderator: \{/);
  });

  it('exactly one rebuttal round: the rebut agents are called once each, never in a loop', () => {
    expect(script).not.toMatch(/\b(for|while)\s*\(/);
    expect(script.match(/agent\('rebut_\d'/g)).toHaveLength(3);
  });
});
