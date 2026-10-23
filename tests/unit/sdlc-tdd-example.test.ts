// examples/sdlc-tdd: the SDLC test-first draft writer, ONE agent per run (args.mode red = test_writer, green = implementer),
// both gpt-6-luna, file tools only and NO Bash (the snapshot holds no installed dependencies: RED / GREEN are proven by
// the local gate). A local PROGRAM seeds the workspace and filters the pulled change set; the workflow judges nothing.
// Real registration validators, no mocks. The workflow is REGISTERED by the main session; this test only validates
// the source + diagram.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkflowCatalog } from '../../src/workflow-catalog.js';
import { scanAgentCalls } from '../../src/workflow-meta.js';

const DIR = resolve(__dirname, '../../examples');
const script = readFileSync(join(DIR, 'sdlc-tdd.workflow.js'), 'utf8');
const mermaid = readFileSync(join(DIR, 'sdlc-tdd.mermaid'), 'utf8');

const LABELS = ['test_writer', 'implementer'];
const MODEL = 'openrouter/openai/gpt-6-luna';
const TOOLS = ['Edit', 'Glob', 'Grep', 'Read', 'Write'];

describe('examples/sdlc-tdd', () => {
  let dir: string;
  let catalog: WorkflowCatalog;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'rwe-tdd-')); catalog = new WorkflowCatalog(dir); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('passes real registration validation (params, phases, scan, swimlane diagram)', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-tdd', script, mermaid });
    expect(v.labels).toEqual(LABELS);
  });

  it('both writers default to a non-Anthropic model (gpt-6-luna)', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-tdd', script, mermaid });
    for (const l of LABELS) {
      expect(v.agents[l].model.default).toBe(MODEL);
      expect(v.agents[l].model.default).not.toMatch(/anthropic|claude/);
    }
  });

  it("every agent has a timeout <= 420000 and the one call fits the relay's 540 s deadline", async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-tdd', script, mermaid });
    for (const l of LABELS) {
      const t = v.agents[l].timeoutMs.default as number;
      expect(t).toBeGreaterThan(0);
      expect(t).toBeLessThanOrEqual(420000);
    }
  });

  it('no Bash (nothing is installed in the snapshot); file tools only, ONE agent per run, no loops', () => {
    const scan = scanAgentCalls(script);
    expect(scan.violations).toEqual([]);
    expect(scan.calls.map((c) => c.label)).toEqual(LABELS);
    for (const c of scan.calls) {
      expect(c.bash).toBeUndefined();
      expect([...(c.allowedTools as string[])].sort()).toEqual(TOOLS);
    }
    expect(script).not.toMatch(/'Bash'|parallel\(/);
    expect(script).toMatch(/mode === 'red'\s*\? await agent\('test_writer'[^]*: await agent\('implementer'/);
    expect(script.match(/agent\('test_writer'/g)).toHaveLength(1);
    expect(script.match(/agent\('implementer'/g)).toHaveLength(1);
    expect(script).not.toMatch(/\b(for|while)\s*\(/);
  });

  it('refuses a run without mode / ledger / src / files, checked up front', () => {
    expect(script).toMatch(/args\.mode/);
    expect(script).toMatch(/if \(!\['red', 'green'\]\.includes\(mode\) \|\| !ledger \|\| !src \|\| !files\) return \{ error: 'ISSUE: /);
  });

  it('each prompt names an explicit file list, the folders it may write, and a hard tool-call cap', () => {
    expect(script).toMatch(/Read ONLY these workspace files[^]*files/);
    expect(script).toMatch(/HARD LIMIT: at most ' \+ maxCalls \+ ' tool calls/);
    expect(script).toMatch(/args\.files/);
    expect(script).toMatch(/args\.maxCalls/);
    expect(script).toMatch(/Source folders \(src\)/);
    expect(script).toMatch(/discards the WHOLE change set/);
    expect(script).toMatch(/You write NO test/);
    // the local --apply filter's rules, told up front so a draft is not spent on a refused change set
    expect(script).toMatch(/never change a file that already exists in the workspace/);
    expect(script).toMatch(/only the stub files the design \/ tasks `- \*\*files:\*\*` name/);
    expect(script).toMatch(/a file the test-first step wrote that the design \/ tasks do not name/);
    expect(script).toMatch(/vendor\//);
  });

  it('no model is asked to push/pull/copy bytes: no workspace_ / base64 / contentB64 in any prompt', () => {
    expect(script).not.toMatch(/workspace_(push|pull)|contentB64|base64/i);
  });

  it('a structured draft is returned, untrusted and nothing judged: the writer row says only whether it answered', () => {
    expect(script).toMatch(/writer: \{ label: mode === 'red' \? 'test_writer' : 'implementer', ok: v != null, value: v \?\? null \}/);
    expect(script).not.toMatch(/REJECTED|APPROVED|verdict|consolidat|gate_passed/i);
  });
});
