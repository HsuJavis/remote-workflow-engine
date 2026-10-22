// examples/sdlc-review-lens: a "multi-model review" that returns EACH reviewer's RAW findings.
// No consolidator agent, no REJECTED verdict acting as authority: the caller (local SDLC gate) judges.
// Real registration validators (WorkflowCatalog.validateRegistration), no mocks.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkflowCatalog } from '../../src/workflow-catalog.js';
import { scanAgentCalls } from '../../src/workflow-meta.js';

const DIR = resolve(__dirname, '../../examples');
const script = readFileSync(join(DIR, 'sdlc-review-lens.workflow.js'), 'utf8');
const mermaid = readFileSync(join(DIR, 'sdlc-review-lens.mermaid'), 'utf8');

const MODELS = [
  'openrouter/google/gemini-3.8-flash',
  'openrouter/z-ai/glm-5.3-flash',
  'openrouter/xiaomi/mimo-v2.6-pro',
];

describe('examples/sdlc-review-lens', () => {
  let dir: string;
  let catalog: WorkflowCatalog;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'rwe-review-lens-')); catalog = new WorkflowCatalog(dir); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('passes real registration validation (params, phases, scan, swimlane diagram)', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-review-lens', script, mermaid });
    expect(v.labels).toHaveLength(3);
  });

  it('declares exactly the three reviewer models as agent defaults', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-review-lens', script, mermaid });
    const models = v.labels.map((l) => v.agents[l].model.default);
    expect(models).toEqual(MODELS);
  });

  it('every reviewer is read-only: allowedTools is exactly Read/Grep/Glob, no bash', () => {
    const scan = scanAgentCalls(script);
    expect(scan.violations).toEqual([]);
    expect(scan.calls).toHaveLength(3);
    for (const c of scan.calls) {
      expect([...(c.allowedTools as string[])].sort()).toEqual(['Glob', 'Grep', 'Read']);
      expect(c.bash).toBeUndefined();
      expect(c.group?.kind).toBe('parallel');
    }
  });

  it('has no consolidator: no fourth agent, no REJECTED/verdict authority, returns each raw finding set', () => {
    expect(scanAgentCalls(script).labels).toHaveLength(3);
    expect(script).not.toMatch(/REJECTED|consolidat|dedup/i);
    expect(script).toMatch(/return\s*\{[^}]*reviewers/s);
  });
});
