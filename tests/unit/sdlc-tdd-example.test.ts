// examples/sdlc-tdd: the SDLC test-first (red) and implementation (green) stages as ONE remote workflow, args.mode
// red|green. red: a test writer writes tests + stubs only; green: an implementer, a read-only verifier that runs the
// caller's testCmd under a kernel-enforced readonly shell, and (only on a reported failure) a fixer. Neither the
// implementer nor the fixer may edit test files: the prompts say so, and since the engine has NO per-agent path
// restriction (AgentOpts = label/phase/schema/model/effort/timeoutMs/isolation/mcp/allowedTools/bash) the real
// enforcement is the local relay PROGRAM diffing workspace_list {path,size,sha256} against the seed manifest.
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

const LABELS = ['test_writer', 'implementer', 'verifier', 'fixer'];
const MODELS = {
  test_writer: 'openrouter/z-ai/glm-5.3-flash',
  implementer: 'openrouter/z-ai/glm-5.3-flash',
  verifier: 'openrouter/anthropic/claude-haiku-5.5',
  fixer: 'openrouter/anthropic/claude-sonnet-5.5',
};
const WRITE_TOOLS = ['Edit', 'Glob', 'Grep', 'Read', 'Write'];

describe('examples/sdlc-tdd', () => {
  let dir: string;
  let catalog: WorkflowCatalog;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'rwe-tdd-')); catalog = new WorkflowCatalog(dir); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('passes real registration validation (params, phases, scan, swimlane diagram)', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-tdd', script, mermaid });
    expect(v.labels).toEqual(LABELS);
  });

  it('binds the agreed models: glm-5.3-flash writes tests and code, haiku-5.5 verifies, sonnet-5.5 fixes', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-tdd', script, mermaid });
    for (const l of LABELS) expect(v.agents[l].model.default).toBe(MODELS[l as keyof typeof MODELS]);
  });

  it('every agent has a timeout <= 420000 and the longest sequential path fits the relay deadline', async () => {
    const v = await catalog.validateRegistration({ name: 'sdlc-tdd', script, mermaid });
    const t = Object.fromEntries(LABELS.map((l) => [l, v.agents[l].timeoutMs.default as number]));
    for (const x of Object.values(t)) { expect(x).toBeGreaterThan(0); expect(x).toBeLessThanOrEqual(420000); }
    expect(t.test_writer! + t.verifier!).toBeLessThanOrEqual(480000); // red
    expect(t.implementer! + t.verifier! + t.fixer!).toBeLessThanOrEqual(480000); // green
  });

  it('tool surfaces: writers have Read/Grep/Glob/Write/Edit and no Bash; the verifier is read-only with a readonly shell', () => {
    const scan = scanAgentCalls(script);
    expect(scan.violations).toEqual([]);
    expect(scan.calls.map((c) => c.label)).toEqual(LABELS);
    for (const c of scan.calls) {
      const tools = [...(c.allowedTools as string[])].sort();
      if (c.label === 'verifier') {
        expect(tools).toEqual(['Bash', 'Glob', 'Grep', 'Read']);
        expect(c.bash).toBe('readonly'); // kernel-enforced: no writable path, not the workspace either
      } else {
        expect(tools).toEqual(WRITE_TOOLS);
        expect(c.bash).toBeUndefined();
      }
    }
  });

  it('mode comes from args and is checked up front; green requires the locked test files and testCmd', () => {
    expect(script).toMatch(/args\.mode/);
    expect(script).toMatch(/\['red', 'green'\]\.includes\(mode\)/);
    expect(script).toMatch(/args\.testCmd/);
    expect(script).toMatch(/args\.testFiles/);
    expect(script).toMatch(/mode === 'green' && !testFiles\.length/);
    expect(script).toMatch(/return \{ error: 'ISSUE: /);
  });

  it('red writes tests + stubs only; green runs the implementer; one slot, never both', () => {
    expect(script).toMatch(/mode === 'red'\s*\?\s*agent\('test_writer'/);
    expect(script).toMatch(/:\s*agent\('implementer'/);
    expect(script).toMatch(/tests and minimal stubs ONLY/);
  });

  it('implementer and fixer prompts forbid editing the locked test files and say the program checks it', () => {
    expect(script).toMatch(/You may NOT create, edit, rename or delete any test file/);
    expect(script).toMatch(/agent\('implementer', \{ prompt: [^}]*LOCK/);
    expect(script).toMatch(/agent\('fixer', \{ prompt: [^}]*LOCK/);
    expect(script).toMatch(/sha256/); // the prompt tells them every test file's hash is compared after the run
  });

  it('every prompt names an explicit file list and a hard tool-call cap', () => {
    expect(script).toMatch(/Read ONLY these workspace files/);
    expect(script).toMatch(/HARD LIMIT: at most ' \+ maxCalls \+ ' tool calls/);
    expect(script).toMatch(/args\.files/);
    expect(script).toMatch(/args\.maxCalls/);
    for (const l of ['implementer', 'fixer']) expect(script).toMatch(new RegExp("agent\\('" + l + "', \\{ prompt: READ_RULES\\("));
    expect(script).toMatch(/agent\('test_writer', \{\s*prompt: READ_RULES\(/);
    expect(script).toMatch(/agent\('verifier', \{\s*prompt: [^}]*Read ONLY these workspace files[^}]*files[^}]*HARD LIMIT: at most 6 tool calls/);
  });

  it('the fixer runs only in green after the verifier reported a failure, and there is exactly one fix round', () => {
    expect(script).toMatch(/mode === 'green' && verify != null && verify\.passed === false/);
    expect(script).not.toMatch(/\b(for|while)\s*\(/);
    expect(script.match(/agent\('fixer'/g)).toHaveLength(1);
    expect(script.match(/agent\('verifier'/g)).toHaveLength(1);
  });

  it('no model is asked to push/pull/copy bytes: no workspace_ / base64 / contentB64 in any prompt', () => {
    expect(script).not.toMatch(/workspace_(push|pull)|contentB64|base64/i);
  });

  it('returns structured, untrusted items and judges nothing', () => {
    expect(script).toMatch(/untrusted: true/);
    expect(script).toMatch(/return \{\s*mode,[^]*test_writer:[^]*implementer:[^]*verifier:[^]*fixer:[^]*locked_test_files: testFiles/);
    expect(script).not.toMatch(/APPROVED|REJECTED|verdict|gate_passed/i);
  });
});
