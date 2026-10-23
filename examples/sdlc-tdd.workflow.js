export const meta = {
  description: 'SDLC test-first draft writer: ONE agent per run. red: a test writer writes compile-able stubs (under the given src folders) and failing tests (under the given tests folders) from the ledger docs and the role contract; green: an implementer writes product code under the src folders only and never a test. Explicit file list, tool-call cap, timeout <= 420000, no Bash (the snapshot holds no installed dependencies: RED / GREEN are proven by the local gate, never here). The local program pulls the changed files and filters them all-or-nothing; the structured result is a draft for the local gate.',
  phases: [{ title: 'write' }],
  params: {
    agents: {
      // not an Anthropic model: the local Claude adequacy reviewer is another vendor (the program also pins it per run)
      test_writer: { model: { type: 'string', default: 'openrouter/openai/gpt-6-luna' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'high' }, timeoutMs: { type: 'number', default: 400000 } },
      implementer: { model: { type: 'string', default: 'openrouter/openai/gpt-6-luna' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'high' }, timeoutMs: { type: 'number', default: 400000 } },
    },
  },
};

// args: { mode: 'red'|'green', ledger: '.sdlc/features/<name>', src: string (newline list of folders), tests: string
//         (newline list of folders, may be empty), files: string (newline list of workspace paths: ledger docs, the code
//         and tests under src / tests, a few build manifests, the role contract under .contract/), target?: string,
//         maxCalls?: number }
// The workspace is seeded by a PROGRAM (scripts/rwe_lens.py); the changed files are pulled and filtered by that program.
const mode = String(args.mode ?? '').trim();
const ledger = String(args.ledger ?? '').trim();
const src = String(args.src ?? '').trim();
const tests = String(args.tests ?? '').trim();
const files = String(args.files ?? '').trim();
if (!['red', 'green'].includes(mode) || !ledger || !src || !files) return { error: 'ISSUE: args.mode (red|green), args.ledger, args.src and args.files are required' };
const target = String(args.target ?? '').trim() || 'Test-first ' + mode + ' for the feature in ' + ledger + '.';
const maxCalls = Number.isInteger(args.maxCalls) && args.maxCalls > 0 && args.maxCalls <= 60 ? args.maxCalls : 40;

const TESTS = {
  type: 'object',
  properties: {
    tests: {
      type: 'array',
      description: 'one entry per test item you wrote (UT/IT/E2E/VAL)',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'UT-xxx / IT-xxx / E2E-xxx / VAL-xxx' },
          title: { type: 'string' },
          traces: { type: 'string', description: 'the DES / REQ ids the test verifies, comma-separated' },
          files: { type: 'string', description: 'path[::test_name], comma-separated: the test files you wrote' },
          asserts: { type: 'string', description: 'what the test asserts, one line' },
        },
        required: ['id', 'title', 'traces', 'files'],
      },
    },
    stubs: { type: 'array', items: { type: 'string' }, description: 'the stub files you wrote under the src folders' },
    notes: { type: 'string' },
  },
  required: ['tests', 'stubs'],
};
const IMPLS = {
  type: 'object',
  properties: {
    impls: {
      type: 'array',
      description: 'one entry per implementation item (per TASK)',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'IMPL-xxx' },
          title: { type: 'string' },
          traces: { type: 'string', description: 'the TASK / DES ids implemented, comma-separated' },
          files: { type: 'string', description: 'the product files you wrote, comma-separated' },
          greens: { type: 'string', description: 'the test ids this item should turn green, comma-separated' },
        },
        required: ['id', 'title', 'traces', 'files', 'greens'],
      },
    },
    notes: { type: 'string' },
  },
  required: ['impls'],
};

const RULES =
  'Context:\n"""' + target + '"""\n' +
  'Read ONLY these workspace files (the role contract under .contract/ defines the work and its format):\n"""' + files + '"""\n' +
  'Source folders (src):\n"""' + src + '"""\n' +
  'Test folders (tests):\n"""' + (tests || '(none: tests live beside the code)') + '"""\n' +
  '\nHARD LIMIT: at most ' + maxCalls + ' tool calls in total. Stop at the cap and answer with what you wrote.\n' +
  'You have no shell: nothing can be installed or run here. Never delete or rename a file. Never write outside the folders named below, and never ' +
  'write build / test / CI configuration, package manifests or scripts, lockfiles, hooks, conftest files, vendor/, .claude/, .mcp.json or ' +
  'anything under .sdlc/, nor a module named like the test framework or a standard-library module — a local program ' +
  'discards the WHOLE change set when any such file changes.\n';

const RED = 'You are the test-first author (red) of a software feature. ' + RULES +
  'Write compile-able stubs from the design signatures under the src folders only (the role contract says how per language: never a stub that ' +
  'fails to import or compile), then the failing tests under the test folders (or beside the code when no test folder is named), each traced ' +
  'to its DES / REQ, failing for the product\'s reason. Add NEW files only: never change a file that already exists in the workspace (earlier ' +
  'tests are regression tests; existing product code is not yours), and under the src folders write ' +
  'only the stub files the design / tasks `- **files:**` name (plus empty __init__.py package markers). Keep every assertion and expected ' +
  'value inside the test files. Return the TESTS JSON object the schema asks for, one entry per test item.';
const GREEN = 'You are the implementer (green) of a software feature. ' + RULES +
  'Read the test items in the ledger\'s 05-tests.md and the test files it names, then write the minimal product code under the src folders that ' +
  'turns them green. You write NO test: never create, change or delete a test file, fixture, mock or snapshot, nor anything under the test ' +
  'folders or any file 05-tests.md names, and never change a file the test-first step wrote that the design / tasks do not name (its helpers ' +
  'and data belong to the tests). Return the IMPLS JSON object the schema asks for.';

phase('write');
const v = mode === 'red'
  ? await agent('test_writer', { prompt: RED, schema: TESTS, allowedTools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'] })
  : await agent('implementer', { prompt: GREEN, schema: IMPLS, allowedTools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'] });

return {
  mode,
  ledger,
  writer: { label: mode === 'red' ? 'test_writer' : 'implementer', ok: v != null, value: v ?? null },
};
