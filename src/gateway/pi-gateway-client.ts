// src/gateway/pi-gateway-client.ts (pi harness v1, owner decisions 1-3; pi-harness-research.md
// §5.2, pi-spike-report.md). `PiGatewayClient implements GatewayClient` — the SAME port
// `ClaudeAgentSdkGatewayClient` implements, selected by `gateway:"pi"` in rwe.config.json
// (composeConfig(), src/main.ts) instead of the default `gateway:"sdk"`.
//
// Status (tracked honestly, not silently): spawns one detached child per dispatch
// (src/gateway/pi-child/entry.ts) speaking JSONL over stdio, routes openrouter/ollama models, maps
// the tool surface with TOOL_UNSUPPORTED_BY_HARNESS refusal, jails file tools, wraps bash through
// real srt confinement with an honest `harness.bash.enforced`, loops `attemptsFor` retries with
// classified 401/403/404-vs-429/5xx errors, bridges MCP (`pi.registerMcpServer`/`exposure:'direct'`)
// and skills (materialized + `SKILL_REQUIRES_READ_TOOL` when no read tool is present), maps
// `tool_call`/`tool_result`/`mcp_init` transcript events, and verifies OpenRouter's `reasoning.effort`
// request shape — all proven against a real local ollama (+ a real stdio MCP server, + real bwrap)
// in this iteration's evidence. Not supported at all (refused, never silently dropped): WebFetch/
// WebSearch/Task/NotebookEdit tools, anthropic/* models, a Claude subscription token.
import { openAiContentPart, type LoadedAttachment } from '../attachments.js';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Interface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, chmodSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AgentOpts, Caps, HarnessDescriptor, Tokens, TranscriptEvent } from '../types.js';
import type { GatewayClient, GatewayResult, EffortApplied } from './client.js';
import { resolveTimeout, attemptsFor } from './client.js';
import { redactHarness } from '../agent-executor.js';
import { parseModelRef } from '../providers.js';
import { RealCliLifecycle } from '../cli-lifecycle.js';
import { buildBashConfinement, readonlyBashRefusal, HOST_SHARED_TMPDIR, sharedCliScratch } from './bash-confinement.js';
import { hostSharedTmpdirPresent } from './host-shared-tmpdir.js';
import { sweepSrtMuxSockets } from './srt-mux-sweep.js';
import { resolveRipgrepOverride } from './pi-child/ripgrep-override.js';
import type { PiChildConfig, PiChildEvent, PiChildPromptLine, PiChildSandboxConfig, PiTurnTiming } from './pi-child/protocol.js';
import type { EventSink } from '../event-log.js';
import { PI_HARNESS_VERSION } from '../harness-info.js';
import { materializeAssets, summarizeMcpInit } from './claude-agent-sdk-client.js';
import { sweepPlantedConfig, prepareDispatchMountTargets } from './project-config-guard.js';
import { resolveMcpConfigs, type ResolveMcpFn } from './mcp-config-resolver.js';
import type { McpServerConfig } from '../mcp-probe.js';
import type { SecretSource } from '../secret-resolver.js';
import { resolveOpenrouterKey } from './openrouter-key.js';

/** Engine tool name -> pi tool name (spec "Tool mapping"). Semantic differences, documented: `Glob`
 *  (gitignore-aware, Claude-shaped globbing) maps to pi's `find` (pi's own docs: "respects
 *  .gitignore", semantically the SAME as Claude's Glob despite the Unix-`find`-shaped name — spike
 *  S6); this engine's jailed `find` operations (session-runner.ts) are a simplified glob matcher
 *  that does NOT replicate gitignore-awareness, a documented simplification. */
const TOOL_NAME_MAP: Record<string, string> = { Read: 'read', Write: 'write', Edit: 'edit', Bash: 'bash', Grep: 'grep', Glob: 'find', LS: 'ls' };

/** spec "Tool mapping": WebFetch, WebSearch, Task, NotebookEdit and any other unmapped tool are
 *  refused at registration and dispatch with TOOL_UNSUPPORTED_BY_HARNESS — never silently dropped.
 *  Returns the pi tool names on success. */
/** review M2: `docs/AUTHORING.md:50` documents `mcp__<server>__<tool>` entries in `allowedTools` as a
 *  valid pre-approval pattern (the sdk gateway's own `Options.allowedTools` convention) — an existing
 *  workflow written that way broke outright on switching to pi before this fix, refused
 *  TOOL_UNSUPPORTED_BY_HARNESS for a name that was never meant to go through the base tool-name map at
 *  all. pi's own MCP tool exposure is controlled entirely by `pi.registerMcpServer(...,
 *  {exposure:'direct'})` (session-runner.ts's `buildResourceLoader`), independent of the base tool
 *  set — passing an `mcp__*` name through harmlessly (never translated, never checked against
 *  `TOOL_NAME_MAP`) is both correct and sufficient: nothing downstream does anything special with it
 *  (`buildCustomTools`'s `want.has(...)` checks simply never match it), and the MCP tool was already
 *  going to be available to the model whenever its server is declared. */
function isMcpToolName(name: string): boolean {
  return name.startsWith('mcp__');
}

/** issue #139(a): the inverse of `TOOL_NAME_MAP`, computed from it (never a second hand-written
 *  table that could drift) — turns a pi-native tool name ('read', 'bash', ...) back into the ENGINE
 *  name ('Read', 'Bash', ...) every transcript consumer (model-probe.ts's `classifyProbe`, dashboard,
 *  run_agent_log) already expects from the sdk gateway. An `mcp__*` name passes through unchanged
 *  (it was never translated going in — see `isMcpToolName`'s own doc). Any OTHER unrecognized name
 *  (a future pi tool this map does not yet know about) also passes through UNCHANGED rather than
 *  being dropped or nulled — an unmapped base tool can never reach dispatch at all (`mapTools`
 *  refuses TOOL_UNSUPPORTED_BY_HARNESS before a child is ever spawned), so this can only be a name
 *  pi itself produces that this map has not been taught yet; losing the name would make the
 *  transcript strictly less useful than keeping pi's own spelling. */
const ENGINE_TOOL_NAME: Record<string, string> = Object.fromEntries(Object.entries(TOOL_NAME_MAP).map(([engine, pi]) => [pi, engine]));
function engineToolName(piName: string): string {
  if (isMcpToolName(piName)) return piName;
  return ENGINE_TOOL_NAME[piName] ?? piName;
}

function mapTools(engineNames: readonly string[]): { ok: true; piNames: string[] } | { ok: false; unmapped: string[] } {
  const piNames: string[] = [];
  const unmapped: string[] = [];
  for (const name of engineNames) {
    if (isMcpToolName(name)) {
      piNames.push(name);
      continue;
    }
    const mapped = TOOL_NAME_MAP[name];
    if (mapped === undefined) unmapped.push(name);
    else piNames.push(mapped);
  }
  return unmapped.length > 0 ? { ok: false, unmapped } : { ok: true, piNames };
}

const DEFAULT_ALLOWED_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash'];

const ENTRY_PATH = fileURLToPath(new URL('./pi-child/entry.ts', import.meta.url));

/** Same benign-env allowlist the sdk gateway's CLI subprocess gets (ENV_ALLOWLIST,
 *  claude-agent-sdk-client.ts) — the pi CHILD process itself (not its bash tool, which is a
 *  separate, stricter layer landing in slice e) never inherits the engine's whole `process.env`,
 *  so `RWE_SECRET_*` is never even reachable by a pi/node_modules extension running inside it. */
const CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM'];

function buildChildEnv(agentDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  // pi-spike-report.md S7: these three flags gate CLI-only code paths in the SDK embedding (no
  // observed effect in-process — `ModelRuntime.create()`'s own `allowModelNetwork` already defaults
  // to false there), set anyway as defense-in-depth per the spike's own recommendation.
  env['PI_OFFLINE'] = '1';
  env['PI_SKIP_VERSION_CHECK'] = '1';
  env['PI_TELEMETRY'] = '0';
  // review B4: MUST be set at process SPAWN, not from inside session-runner.ts after
  // `@earendil-works/pi-coding-agent` is already imported — `tools-manager.js` computes
  // `const TOOLS_DIR = getBinDir()` as a MODULE-LEVEL constant, frozen the instant the package's
  // module graph first loads (a static top-level `import` in session-runner.ts, which runs before
  // ANY function body in that file). Setting this env var later has no effect; setting it here, on
  // the env the child process is BORN with, does.
  env['PI_CODING_AGENT_DIR'] = agentDir;
  return env;
}

const ZERO_TOKENS: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// issue #158 F4: bounds how long `_dispatchOnce` waits for `child.stdout` to reach EOF after 'exit'
// fires before concluding the child really did exit with no result — see that call site's own doc.
//
// #158 F4 / #163 B1 / #162 B (fix-of-the-fix): `child.stdout`'s own 'end' event (the deterministic
// EOF signal that call site already waits for) stays the PRIMARY decision point — this bound is only
// the fallback for a child that exited but never reaches stdout EOF at all (the documented setsid-
// grandchild case). It was 1000ms, reasoned about against an idle host; a real-engine check under
// concurrent load (~150 sandbox forks + ~48 pi children, no global backpressure) measured this
// process's own event-loop delay up to 8384ms, which is long enough to blow through 1000ms even on
// an ordinary successful exit whose 'end' is merely queued, not missing — misreporting it as "pi
// child exited before reporting a result". Raised well past the observed stall so the deterministic
// 'end' signal, not this timer, decides the ordinary case; a genuinely abandoned grandchild is still
// bounded, just more generously.
const EXIT_STDOUT_GRACE_MS = 30_000;

/** issue #139(b): every effort level `AgentOpts['effort']` can be, lowest first — used to pick the
 *  lowest level a MANDATORY-reasoning model actually advertises (`caps.reasoningEfforts`) when a
 *  dispatch asked for no effort at all. */
const EFFORT_LEVELS: ReadonlyArray<NonNullable<AgentOpts['effort']>> = ['low', 'medium', 'high', 'xhigh', 'max'];

/** issue #139(b): the probe (and any other effort-less dispatch) used to leave `effort` unset for
 *  EVERY call — under pi that collapses to `thinkingLevel:'off'` -> OpenRouter `reasoning.effort:
 *  'none'`, which a mandatory-reasoning endpoint (glm-5.3-flash, gemini-3.8-flash) rejects with a
 *  terminal 400 ("Reasoning is mandatory for this endpoint and cannot be disabled"). `'low'` is the
 *  floor when the catalog names no narrower list (every mandatory-reasoning endpoint seen so far
 *  supports it); when the catalog DOES name specific levels (`caps.reasoningEfforts`,
 *  OpenRouter's own `supported_efforts`), the lowest one it actually lists wins instead, so this
 *  never requests a level the model does not advertise. */
function lowestSupportedEffort(efforts: readonly string[] | undefined): NonNullable<AgentOpts['effort']> {
  if (!efforts || efforts.length === 0) return 'low';
  return EFFORT_LEVELS.find((level) => efforts.includes(level)) ?? 'low';
}

/** issue #139(b): the ONE place this gateway decides what effort actually goes out — the caller's
 *  own `opts.effort` always wins; only when it asked for NOTHING AT ALL and the PINNED catalog
 *  capability says this openrouter model's endpoint REQUIRES reasoning does this synthesize the
 *  floor level instead of leaving it off. Scoped to openrouter only: ollama has no reasoning dial at
 *  all (PROVIDER_CAPS.ollama.effort is null), so "mandatory" can never apply to it. Every
 *  effort-less dispatch through this gateway goes through this function — the probe (model-probe.ts)
 *  is just one caller among the rest, not special-cased. */
function effectiveEffort(requested: AgentOpts['effort'], provider: string, caps: Caps | undefined): AgentOpts['effort'] {
  if (requested !== undefined) return requested;
  if (provider !== 'openrouter' || caps?.reasoningMandatory !== true) return undefined;
  return lowestSupportedEffort(caps.reasoningEfforts);
}

// residual fix (srt-mux socket leak): `sweepSrtMuxSockets` moved to its own module
// (srt-mux-sweep.ts) so `pi-confinement-probe.ts` can apply the SAME belt-and-suspenders sweep to
// the boot/--check-config probe child (review L1) without duplicating it — see that module's own
// header for the full "why" (async reset() racing process exit / a SIGKILLed child never running
// any exit handler at all). Here it is applied to the pi CHILD's own pid (SandboxManager runs
// in-process with session-runner.ts, never a grandchild — byte-identical to `child.pid`), as the
// backstop for the child's own `SandboxManager.reset()` call (session-runner.ts) losing the
// process-exit race, or the child being killed outright (abort/timeout).

/** residual fix, found by the real-tier MCP abort test (tests/acceptance/pi-harness-mcp-real.test.ts):
 *  `npm exec`/`npx` — what every stdio MCP server config in this engine launches through — calls
 *  `setpgid`/`setsid` on itself immediately at startup, becoming its OWN process group leader.
 *  Confirmed empirically (`ps -eo pid,pgid,sid` during a live abort): the npm-exec process's pgid
 *  equals its own pid, not the pi child's. The existing group-kill (#129 semantics, `killGroup(-
 *  childPid)`) can therefore NEVER reach it or its own children on abort/timeout — a real,
 *  reproducible leak (an `npx`-launched MCP server + its own node grandchild left running after an
 *  early abort), not a hypothetical. `/proc/<pid>/task/<pid>/children` (Linux-only, matching every
 *  other Linux-specific assumption already in this file) lists a process's DIRECT children with no
 *  dependency on process-group membership at all — walked recursively here to capture the FULL
 *  descendant tree, then every captured pid is killed directly, reaching an escaped grandchild the
 *  group-kill cannot. Captured and killed in ADDITION to (never instead of) the existing group-kill:
 *  the group-kill is still correct and sufficient for everything that does NOT escape its group. */
function linuxDirectChildren(pid: number): number[] {
  try {
    const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
    return raw.length === 0 ? [] : raw.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

function collectDescendantPids(rootPid: number): number[] {
  const all: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const kid of linuxDirectChildren(pid)) {
      all.push(kid);
      queue.push(kid);
    }
  }
  return all;
}

function killDescendantsBestEffort(childPid: number | undefined): void {
  if (childPid === undefined) return;
  for (const pid of collectDescendantPids(childPid)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone — fine */ }
  }
}

/** residual hardening (coordinator review, 2026-10-03): `agentDir` used to live at
 *  `<workspace>/.pi-agent-dir` — INSIDE the file-tool jail root (`assertJailed` in session-runner.ts
 *  checks containment against `config.cwd`, i.e. the workspace) and, when confined, inside bash's
 *  default-allowed area — so a Read/Write/Edit tool call, or Bash on an unconfined host, could plant
 *  pi config/extensions/an MCP config there for a LATER dispatch to load, and `workspace_pull` could
 *  read `mcp.log` back out (issue #128's exact concern class). Fixed by moving it OUTSIDE the
 *  workspace entirely: a per-dispatch directory under `os.tmpdir()` (never under `workRoot` or the
 *  workspace, so it needs no containment logic of its own — `isPathContained` against `config.cwd`
 *  already excludes it), mode 0700, created before the child is spawned and removed when the dispatch
 *  ends (success, error, abort or timeout alike). Explicitly added to the sandbox's `denyRead` too
 *  (not just "never in allowRead/allowWrite") as the belt to this suspenders. */
// review M4: ALL per-dispatch agentDirs live under ONE engine-owned parent, so a single `denyRead`
// entry on the PARENT (added to the sandbox once, below) hides every sibling dispatch's agentDir —
// including its mcp.log, which can carry another run's MCP-server-controlled log lines — from THIS
// dispatch's confined Bash. Denying only "this dispatch's own dir" (the earlier shape) left every
// OTHER dispatch's dir fully readable, since confined Bash's deny-by-default reads are scoped to
// explicitly denied directories, not "everything under os.tmpdir() this engine did not allow".
//
// review R2-1 (coordinator round 2, HIGH): the parent used to be ONE FIXED, well-known name
// (`join(tmpdir(), 'rwe-pi-agentdirs')`) shared by every uid on the host. `mkdirSync(recursive)`
// silently accepts a directory ANOTHER uid created first; the swallowed `chmodSync` EPERM then left
// that directory's real mode whatever that other uid left it at. Two concrete failures followed:
// (a) on a host where more than one uid runs this engine (a dev user AND the `rwe` service user
// sharing one /tmp — exactly this host), whichever uid wins the race owns it — every OTHER uid's
// `mkdtempSync` inside it then throws EACCES, and that throw happened OUTSIDE any try/catch in
// `invoke()`, escaping as a rejected promise instead of a typed `GatewayResult` (about 60 ungated
// unit tests hit this in the self-update's `npm test`); (b) a local user can pre-create the SAME
// well-known path world-writable or as a symlink, race the engine's own per-dispatch `bin/rg` shim
// (executed ON THE HOST, unsandboxed, by pi's Grep tool) into place before the agent's first Grep
// call — code execution as the engine uid.
//
// Fixed two ways: (1) no more fixed name — the parent is `<workRoot>/pi-agentdirs` when this
// gateway was given a `confinement.workRoot` (composeConfig forwards the SAME workRoot the sdk
// gateway/RunManager use, already engine-owned and already wholesale denyRead for confined Bash),
// or a PRIVATE `mkdtemp`-generated parent created once per PROCESS when no workRoot was wired at
// all (many unit tests) — never a literal string another process could predict or pre-create either
// way. (2) every candidate parent is `lstat`-verified before use: a real directory (not a symlink),
// owned by `process.getuid()`, mode exactly 0700 — refused via a typed `AgentDirUnavailableError`
// otherwise, which `invoke()` (below) converts to a `GatewayResult`, never an escaping exception. A
// failed `chmodSync` is no longer swallowed as "best-effort, the denyRead entry is the real
// control" — the denyRead entry does not help against a directory the engine does not even own,
// which is exactly (b)'s scenario.
class AgentDirUnavailableError extends Error {}

/** `checkMode: false` (review round 3, LOW-1) is used for the PRE-chmod check: a pre-existing entry
 *  must be confirmed "not a symlink, a real directory, owned by us" BEFORE `chmodSync` ever touches
 *  it — `chmodSync` FOLLOWS a symlink, so calling it first (the pre-fix order) silently reconfigured
 *  whatever a planted symlink pointed at before this function ever got a chance to refuse it. The
 *  mode itself is irrelevant at that stage (it may legitimately need repairing, which IS the
 *  "repairs the mode" case below) — only re-checked, with `checkMode` at its default `true`, AFTER
 *  chmod has actually run. */
function verifyPrivateDir(path: string, opts: { checkMode?: boolean } = {}): void {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    throw new AgentDirUnavailableError(`cannot stat ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  // `lstat` never follows a symlink, so a symlink's own isDirectory() is already false regardless
  // of what it points to — `isSymbolicLink()` is checked too, explicitly, so the refusal message
  // names the actual reason rather than a generic "not a directory".
  if (st.isSymbolicLink()) {
    throw new AgentDirUnavailableError(`${path} is a symlink, refusing to use it as the agentDir parent`);
  }
  if (!st.isDirectory()) {
    throw new AgentDirUnavailableError(`${path} is not a directory, refusing to use it as the agentDir parent`);
  }
  const ownUid = process.getuid?.();
  if (ownUid !== undefined && st.uid !== ownUid) {
    throw new AgentDirUnavailableError(`${path} is owned by uid ${st.uid}, not this process's own uid ${ownUid} — refusing to use a directory this engine does not own`);
  }
  if (opts.checkMode !== false && (st.mode & 0o777) !== 0o700) {
    throw new AgentDirUnavailableError(`${path} has mode ${(st.mode & 0o777).toString(8)}, expected 0700 — refusing to use it as the agentDir parent`);
  }
}

// The per-process fallback (no `confinement.workRoot` wired at all) — memoized PER DIRECTORY NAME so
// repeated dispatches in one process reuse the SAME private parent rather than minting a fresh
// randomly named directory every single call, and two different scratch kinds (agentDirs, pi-tmp —
// review round 3, R3-1) each get their OWN private directory, never sharing one. Removed at process
// exit (best-effort) so a workRoot-less engine (or a vitest worker constructing many gateways across
// many test files) never leaks one.
const processLocalScratchParents = new Map<string, string>();

/** Shared by `piAgentDirParent` (review R2-1) and `piTmpDirParent` (review round 3, R3-1) — both
 *  need the exact same "one engine-owned, verified, 0700 parent under workRoot, or a private
 *  per-process mkdtemp fallback" shape, differing only in the directory NAME. `dirName` is also the
 *  per-process fallback's name prefix, so two different kinds never collide (and the error `new
 *  Error` messages below name the engine's-own `dirName`, not a hardcoded "agentDir" literal, now
 *  that this function is used for more than that one purpose). */
function verifiedScratchParent(workRoot: string | undefined, dirName: string): string {
  if (workRoot !== undefined) {
    const parent = join(workRoot, dirName);
    // review round 3, LOW-1: verify a PRE-EXISTING entry BEFORE ever chmod'ing it — `chmodSync`
    // follows a symlink, so chmod-then-verify (the pre-fix order) silently reconfigured whatever a
    // planted symlink pointed at before the refusal below ever ran. `checkMode:false` here: the
    // mode may legitimately need repairing below (same uid, just too permissive) — only "is this
    // even a real directory this engine owns" is checked pre-chmod, never the mode itself.
    let alreadyExists = true;
    try { lstatSync(parent); } catch { alreadyExists = false; }
    if (alreadyExists) {
      verifyPrivateDir(parent, { checkMode: false });
    } else {
      try {
        mkdirSync(parent, { recursive: true });
      } catch (err) {
        throw new AgentDirUnavailableError(`cannot create ${parent}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      chmodSync(parent, 0o700);
    } catch (err) {
      throw new AgentDirUnavailableError(`cannot chmod ${parent} to 0700: ${err instanceof Error ? err.message : String(err)}`);
    }
    verifyPrivateDir(parent);
    return parent;
  }
  let dir = processLocalScratchParents.get(dirName);
  if (dir === undefined) {
    try {
      dir = mkdtempSync(join(tmpdir(), `rwe-${dirName}-`));
    } catch (err) {
      throw new AgentDirUnavailableError(`cannot create a private ${dirName} parent: ${err instanceof Error ? err.message : String(err)}`);
    }
    verifyPrivateDir(dir);
    processLocalScratchParents.set(dirName, dir);
    const dirToRemove = dir;
    process.once('exit', () => { try { rmSync(dirToRemove, { recursive: true, force: true }); } catch { /* best-effort */ } });
  }
  return dir;
}

function piAgentDirParent(workRoot: string | undefined): string {
  return verifiedScratchParent(workRoot, 'pi-agentdirs');
}

/** review round 3 (HIGH, R3-1): srt (`@anthropic-ai/sandbox-runtime`) sets the confined bash
 *  subprocess's `TMPDIR` to `process.env.CLAUDE_CODE_TMPDIR || process.env.CLAUDE_TMPDIR ||
 *  '/tmp/claude'` (sandbox-utils.js) — never set by this gateway before this fix, so every confined
 *  dispatch got the bare literal fallback. Two concrete failures, both reproduced live: (a) when
 *  `/tmp/claude` does not exist (the normal case on a fresh host), `mktemp` and anything else that
 *  honors `$TMPDIR` fails inside EVERY confined bash call; (b) when it exists, it is shared across
 *  EVERY run and EVERY principal on the host — one dispatch's `echo secret > $TMPDIR/f` was read
 *  back by a completely unrelated dispatch's `cat /tmp/claude/f`, and any local user can pre-create
 *  the directory to plant or read what pi writes there.
 *
 *  Fixed in two parts: (1) point `CLAUDE_CODE_TMPDIR` at a per-dispatch, per-process-VERIFIED scratch
 *  (`piTmpDirParent`, below — the exact same shape as `piAgentDirParent`; set in session-runner.ts,
 *  right before the sandbox is ever initialized), so well-behaved `$TMPDIR`-aware tools (mktemp, pip,
 *  npm, compilers, ...) never touch the shared path at all. (2) `denyWrite: ['/tmp/claude']` (below) —
 *  srt binds `/tmp/claude` READ-ONLY rather than hiding it: `/tmp/claude` is unconditionally one of
 *  srt's OWN write paths (`SANDBOX_OWN_WRITE_PATHS` in sandbox-utils.js — a static literal, never
 *  derived from `TMPDIR` and never excludable through any public `SandboxConfig` field: "What the
 *  sandbox itself needs (stdio, /tmp/claude) is never left out", by srt's own doc comment), and a
 *  `denyRead` entry for it is a no-op — srt's own tmpfs-mount step (`pushReadDenyDirMounts`,
 *  linux-sandbox-utils.js) unconditionally RE-BINDS every write-allowed path sitting under a tmpfs it
 *  just mounted, using the REAL host directory ("tmpfs wiped any earlier write binds under this path
 *  — restore them", by its own comment), and `/tmp/claude` is always write-allowed. Confirmed live,
 *  round 3: a planted `/tmp/claude/leak.txt` stayed fully readable with `denyRead` set (alone or
 *  together with `denyWrite`). `denyWrite` alone DOES work, though (also confirmed live): writes
 *  correctly fail ("Read-only file system") while the real content stays readable — the SAME read
 *  exposure as every other host `/tmp` path confined Bash can already read (round 1 parity, not a new
 *  hole), never a write channel between runs or principals.
 *
 *  review round 4 (R4-2, owner ruling): an earlier version of this fix REFUSED the dispatch outright
 *  (`HOST_SHARED_TMPDIR_UNSAFE`) whenever `/tmp/claude` existed, reasoning that masking its content
 *  was impossible and this engine must never delete a shared host path's files (true, and still true
 *  — see above). That refusal is DROPPED: round 4 proved live that confined Bash cannot itself create
 *  `/tmp/claude` (the host's real `/tmp` is bind-mounted READ-ONLY inside the sandbox — `mkdir
 *  /tmp/claude`, `mkdir -p .../x`, `ln -s` and a bare `touch` under `/tmp` all failed with "Read-only
 *  file system", and nothing appeared on the host afterwards), and that `denyWrite` alone already
 *  closes the one channel that matters even under TOCTOU (planted the host `/tmp/claude` mid-dispatch,
 *  between a dispatch's own existence check and its next Bash call — the write still failed read-only,
 *  live, both sequentially and under two concurrent dispatches racing each other). So an existing
 *  `/tmp/claude` buys an attacker nothing beyond ordinary host-`/tmp` read access it already has, and
 *  the refusal's own cost was real: ANY unprivileged local user (or an admin-provisioned stdio MCP
 *  server) could run `mkdir /tmp/claude` and deny confined pi Bash service to the WHOLE host, since
 *  this engine deliberately never deletes a path it does not own outright — nothing short of an
 *  operator intervening would ever clear it. Replaced with a non-blocking, operator-visible warning
 *  (`hostSharedTmpdirPresent()`, `agent.host_shared_tmpdir_present` on the event sink, below) — the
 *  dispatch proceeds exactly as it would if `/tmp/claude` were absent; nothing on the host is ever
 *  touched either way.
 *
 *  Issue #131: the `denyWrite:['/tmp/claude']` half of this fix (and the `HOST_SHARED_TMPDIR`
 *  constant itself) moved into the SHARED `buildBashConfinement()` (bash-confinement.ts) so the sdk
 *  gateway gets the identical protection — this gateway no longer appends it a second time below
 *  (see the `sandbox.filesystem` assignment's own comment). `hostSharedTmpdirPresent()` (the
 *  existence check for the warning event) moved to `host-shared-tmpdir.ts`, imported by both
 *  gateways, for the same "one fix, not two" reason — kept out of pi-gateway-client.ts and out of
 *  bash-confinement.ts (its own header declares it PURE; `lstatSync` is not) to avoid a circular
 *  import (this file already imports FROM claude-agent-sdk-client.ts). */

/** review round 3, R3-1: a per-dispatch TMPDIR scratch, the SAME verified-parent shape as
 *  `piAgentDirParent` — see the `HOST_SHARED_TMPDIR` doc just above for the full "why". */
function piTmpDirParent(workRoot: string | undefined): string {
  return verifiedScratchParent(workRoot, 'pi-tmp');
}

/** Issue #144: a per-dispatch, per-process-VERIFIED scratch for declared-skill materialization —
 *  the SAME shape as `piAgentDirParent`/`piTmpDirParent`, its own verified parent so it can be
 *  granted `allowRead`-only (never `allowWrite`, unlike `tmpDir`) for confined Bash. */
function piSkillDirParent(workRoot: string | undefined): string {
  return verifiedScratchParent(workRoot, 'pi-skills');
}

/** Reused for BOTH the per-dispatch agentDir (under `piAgentDirParent()`) and the per-dispatch TMPDIR
 *  scratch (under `piTmpDirParent()`, review round 3 R3-1) — `mkdtempSync` is itself what makes this
 *  safe for either purpose (atomically unique, created 0700 by the OS already; the explicit
 *  `chmodSync` below is belt-and-suspenders against an unusual umask). */
function buildPiAgentDirIn(parent: string): string {
  const dir = mkdtempSync(join(parent, 'd-'));
  chmodSync(dir, 0o700);
  return dir;
}

/** Reused for both scratch kinds (see `buildPiAgentDirIn`'s own doc). */
function removePiAgentDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
}

function addTokens(a: Tokens, b: Tokens): Tokens {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

/** A failed `GatewayResult`'s `tokens` field types its cache fields optional (unlike the ok arm) —
 *  normalized to 0 before folding into `addTokens`, same convention `claude-agent-sdk-client.ts`'s
 *  own retry loop uses at its equivalent fold site. */
function normalizeTokens(t: Partial<Tokens> & { input: number; output: number }): Tokens {
  return { input: t.input, output: t.output, cacheRead: t.cacheRead ?? 0, cacheWrite: t.cacheWrite ?? 0 };
}

/** rest of slice (f) ("Error classification"): pi's `AssistantMessage.errorMessage` is a plain
 *  string built by pi-ai's own `formatProviderError` (`<status>: <body>` or `<prefix> (<status>):
 *  <body>` when a status/body were extracted from the provider SDK's error object, else the raw
 *  `error.message` verbatim) — there is NO structured status anywhere on the wire our adapter can
 *  read instead (confirmed by reading `pi-ai/dist/types.d.ts`'s `AssistantMessage` shape: only
 *  `errorMessage?: string` and an unrelated `rawStopReason?: string`), so unlike the sdk gateway's
 *  `classifyApiError` (which classifies a closed, typed SDK error-kind union), this one has to
 *  pattern-match the composed string. Three shapes covered: a bare leading status (openai-node's own
 *  `${status} ${message}`, e.g. "401 Incorrect API key provided..."), `formatProviderError`'s own
 *  no-prefix form (`"<status>: <body>"`), and its prefixed form (`"<prefix> (<status>): <body>"`).
 *  401/403/404 -> 'terminal' (retrying costs a full timeout against a provider that already said no,
 *  same rationale as `classifyApiError`); every other status (429/5xx/etc.), and a message with NO
 *  extractable status at all (keyword-only text like "overloaded" or a network error) -> 'retry' —
 *  the same "absent means retry" default `classifyApiError` uses for its own 'unknown' bucket. */
const TERMINAL_HTTP_STATUSES = new Set([401, 403, 404]);

export function classifyPiErrorMessage(message: string): 'terminal' | 'retry' {
  const match = message.match(/^(\d{3})\b/) ?? message.match(/\((\d{3})\)/) ?? message.match(/^(\d{3}):/);
  if (match === null) return 'retry';
  return TERMINAL_HTTP_STATUSES.has(Number(match[1])) ? 'terminal' : 'retry';
}

export interface PiGatewayConfig {
  /** The OpenRouter API key, from the same secret store `resolveAnthropicAuth` reads from
   *  (RWE_SECRET_OPENROUTER_API_KEY / OPENROUTER_API_KEY) — injected only into the pi child's
   *  memory via `setRuntimeApiKey`, never into bash env, never to disk. */
  secretSource?: { resolve(name: string): string | undefined };
  /** `OLLAMA_BASE_URL` — same meaning as the rest of the engine (default `http://localhost:11434`). */
  ollamaBaseUrl?: string;
  timeoutMs?: number;
  retries?: number;
  /** slice (g): the asset-catalog-backed MCP resolver — late-bound via `bindResolveMcp` (see that
   *  method's own doc), never set here directly in production. Absent/no declared names -> no MCP
   *  servers registered, same as today. */
  resolveMcp?: ResolveMcpFn;
  /** v37 (ARCH-181/262): the pi-PATH confinement posture — a SEPARATE measurement from the sdk
   *  gateway's own boot probe (srt may not match the CLI-bundled sandbox-runtime version; the pi
   *  path also needs the ripgrep-binary override the sdk path never required). Set once at boot by
   *  main.ts's pi-path probe, forwarded through composeConfig() exactly like
   *  `ClaudeAgentSdkGatewayConfig.confinementPosture`. Not yet consumed (slice e wires bash
   *  confinement); carried now so composeConfig()'s wiring doesn't change shape later. */
  confinementPosture?: 'confined' | 'unconfined';
  /** v37-equivalent (ARCH-176/177 parity): the SAME grant/protected/workRoot block
   *  `buildBashConfinement()` consumes on the sdk gateway, forwarded by composeConfig() from the
   *  SAME resolved values (resolvedGrants/protectedFiles/workRoot/homeDir/allowReadPaths) — one
   *  resolution, two gateways. */
  confinement?: { allowHostPaths: readonly string[]; protectedFiles: readonly string[]; workRoot: string | undefined; homeDir?: string; allowReadPaths?: readonly string[] };
  /** D-F11 parity: the configurable default core tool set, forwarded from `defaultAllowedTools` in
   *  rwe.config.json. Omitted -> DEFAULT_ALLOWED_TOOLS. */
  defaultAllowedTools?: string[];
  /** Test/engine seam: overrides `node --experimental-transform-types <entryPath>` — a unit test
   *  injects a fake child process instead of spawning a real one. Omitted -> the real spawn below. */
  spawnChild?: typeof spawn;
  /** Test seam: overrides the resolved entry.ts path. */
  entryPath?: string;
  /** Test seam: overrides `resolveRipgrepOverride()` — a unit test injects a fake resolved override
   *  without depending on which `@anthropic-ai/claude-agent-sdk-*` platform package is installed. */
  resolveRipgrepOverride?: () => { command: string; argv0: 'rg' } | null;
  /** slice (i): overrides OpenRouter's base URL — a recording fake server stands in for
   *  `https://openrouter.ai/api/v1` so the request shape (model id, tools, `reasoning.effort`) can
   *  be verified with no real OpenRouter key. Omitted -> the real OpenRouter endpoint. */
  openrouterBaseUrl?: string;
  /** How many pi children to keep started ahead of demand. A child spends ~1.1 s importing pi before
   *  it can read its config, and that import does not depend on the dispatch, so a child started
   *  early has already paid it when a dispatch takes it. Filled lazily (on the first dispatch, then
   *  topped up after every take), never at construction. Omitted or 0 -> every dispatch spawns its
   *  own child, as before. */
  warmPool?: number;
  /** How many `keepSession` conversations may be open at once; omitted -> MAX_KEPT_SESSIONS. */
  maxKeptSessions?: number;
}

/** One spawned pi child plus what was fixed at its spawn. `agentDir` is the child's own: pi freezes
 *  `PI_CODING_AGENT_DIR` when its modules load (see `buildChildEnv`), so a child started ahead of its
 *  dispatch must carry the directory it was born with, and that dispatch uses it. */
interface PiChildHandle {
  child: ChildProcess;
  agentDir: string;
  /** Last 4 KiB of stderr since spawn (a warm child may have written some while it waited). */
  stderr: { tail: string };
  exited: boolean;
  taken: boolean;
}

/** How long a kept conversation may sit idle before it is closed even though its run has not ended
 *  (a backstop: the run's own end is what normally closes it). */
const KEPT_SESSION_IDLE_MS = 10 * 60_000;
/** At most this many `keepSession` conversations stay open at once (each is an idle node process,
 *  outside the agent concurrency limit). Beyond it a `keepSession` call runs on its own. */
const MAX_KEPT_SESSIONS = 16;
/** After stdin closes, how long a kept child gets to dispose and exit before it is killed. */
const KEPT_SESSION_EXIT_GRACE_MS = 5_000;

/** One `keepSession` conversation: a pi child kept running between calls of the same run + label. */
interface PiKeptSession {
  key: string;
  runId: string;
  label: string;
  /** What a later call must match to continue it (model, effort, tools, bash, assets, workspace,
   *  systemPrompt, schema). */
  fingerprint: string;
  handle: PiChildHandle;
  rl: Interface;
  /** Routes the child's stdout lines to the turn in flight; unset between turns. */
  onLine?: (line: string) => void;
  /** Called by the turn in flight once it has its `final`/`error`. */
  turnDone?: () => void;
  /** The opening config without its key, for the runner's details. */
  childConfig: PiChildConfig;
  /** Directories this conversation owns (agentDir, tmpDir, skill dir), removed when it closes. */
  dirs: string[];
  descriptor: HarnessDescriptor;
  descriptorFor: (prompt: string) => HarnessDescriptor;
  effortApplied?: EffortApplied;
  /** Completed turns. */
  turns: number;
  /** The child's running assistant-message counter (`seq`), across every turn. */
  seq: number;
  busy: boolean;
  closed: boolean;
  idleTimer?: NodeJS.Timeout;
}

/** What `invoke()` hands down when this call should open a kept conversation. */
interface KeepRequest {
  key: string;
  label: string;
  fingerprint: string;
  /** Directories a successfully opened conversation took over; `invoke()` must not remove them. */
  adopted: Set<string>;
  descriptorFor?: (prompt: string) => HarnessDescriptor;
  effortApplied?: EffortApplied;
}

function keepFingerprint(req: { opts: AgentOpts; assets?: { declared: { skills: string[]; mcp: string[] } }; caps?: Caps }, workspace: string): string {
  return JSON.stringify([
    req.opts.model ?? null, req.opts.effort ?? null, req.opts.allowedTools ?? null, req.opts.bash ?? null,
    req.opts.mcp ?? null, req.assets?.declared ?? null, req.caps?.reasoning ?? null, workspace,
    // the system prompt and the StructuredOutput tool are fixed when the conversation opens
    req.opts.systemPrompt ?? null, req.opts.schema ?? null,
  ]);
}

/** pi's session system prompt when the author wrote none. */
export const PI_DEFAULT_SYSTEM_PROMPT = 'You are a helpful assistant.';

/** Appended to the system prompt (never to the author's user prompt) when `opts.schema` is set —
 *  the same placement the Claude CLI uses for its own `outputFormat` instruction. */
export const PI_STRUCTURED_OUTPUT_INSTRUCTION =
  'When you have finished the task, you MUST call the StructuredOutput tool exactly once; its input is your final answer and is the only part of your reply that is returned. Do not answer in text instead.';

/** The system prompt a pi dispatch runs under: the author's own `opts.systemPrompt` (or pi's
 *  default), plus the StructuredOutput instruction when the call carries a schema. */
export function piSystemPrompt(opts: AgentOpts): string {
  const base = opts.systemPrompt ?? PI_DEFAULT_SYSTEM_PROMPT;
  return opts.schema !== undefined ? `${base}\n\n${PI_STRUCTURED_OUTPUT_INSTRUCTION}` : base;
}

/** `tool_call`/`tool_result` events carry their args/result JSON-stringified by the child (protocol.ts's
 *  own doc on why) — parsed back here defensively for the transcript consumer. */
function safeParse(json: string): unknown {
  try { return JSON.parse(json); } catch { return json; }
}

export class PiGatewayClient implements GatewayClient {
  /** issue #138 review L-138-3: a fixed, structural identity property (the SAME literal every
   *  dispatch's own `GatewayResult.transport`/`HarnessDescriptor.transport` carries) — lets a
   *  caller (`server.ts`'s active-harness detection) know WHICH gateway this is directly, without
   *  an `instanceof` branch (this codebase's own established pattern for a second `GatewayClient`
   *  implementation — see `BindableGateway`'s doc in server.ts) and without depending on a SEPARATE,
   *  indirect proxy signal (`ServerConfig.harnessProviders`) that a hand-built server can omit. */
  readonly transport = 'pi' as const;
  private readonly _cliLifecycle = new RealCliLifecycle({});
  // research doc §3.1 "generalize the late binds": mirrors ClaudeAgentSdkGatewayClient's own
  // `_eventSink` exactly — a no-op default (nothing bound yet is NEVER confused with "did it"),
  // late-bound by server.ts's existing structural `BindableGateway` check (`bindable?.bindEventSink?.`),
  // which already calls this method on ANY gateway that implements it — no server.ts change needed.
  private _eventSink: EventSink = () => {};
  /** Started children nobody has taken yet; see `PiGatewayConfig.warmPool`. */
  private readonly _warm: PiChildHandle[] = [];
  private _stopped = false;
  /** `keepSession` conversations by run + label; `_opening` reserves a key while its first turn runs. */
  private readonly _sessions = new Map<string, PiKeptSession>();
  private readonly _opening = new Set<string>();

  constructor(private readonly _config: PiGatewayConfig) {}

  private _spawnPiChild(agentDir: string, cwd: string): PiChildHandle {
    const spawnImpl = this._config.spawnChild ?? spawn;
    const entryPath = this._config.entryPath ?? ENTRY_PATH;
    const child = spawnImpl('node', ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', entryPath], {
      cwd,
      env: buildChildEnv(agentDir),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const handle: PiChildHandle = { child, agentDir, stderr: { tail: '' }, exited: false, taken: false };
    child.stderr?.on('data', (d: Buffer) => { handle.stderr.tail = (handle.stderr.tail + d.toString()).slice(-4096); });
    child.once('exit', () => {
      handle.exited = true;
      if (!handle.taken) {
        // A warm child that died before anyone took it (or was stopped): drop it and its directory.
        const at = this._warm.indexOf(handle);
        if (at >= 0) this._warm.splice(at, 1);
        removePiAgentDir(agentDir);
      }
    });
    child.once('error', () => { handle.exited = true; });
    // A child that dies before (or while) we write to it turns that write into an EPIPE 'error' on
    // its stdin; unhandled, that would take this whole process down. The exit is what reports it.
    child.stdin?.on('error', () => { handle.exited = true; });
    return handle;
  }

  /** Tops the warm pool up to `warmPool`. A warm child is born with the same allowlisted env as any
   *  other and no dispatch data at all (config, prompt and key only ever arrive on its stdin), in its
   *  own fresh agentDir under the same verified parent, so it is denied to every other dispatch's
   *  confined Bash exactly like a per-dispatch agentDir. It is unref'd while idle so it never keeps
   *  this process alive; if this process dies its stdin closes and the child exits by itself. */
  private _refillWarm(): void {
    const size = this._config.warmPool ?? 0;
    if (size <= 0 || this._stopped) return;
    while (this._warm.length < size) {
      let agentDir: string;
      try {
        agentDir = buildPiAgentDirIn(piAgentDirParent(this._config.confinement?.workRoot));
      } catch {
        return; // no warm child today; dispatches keep spawning their own, which report the error
      }
      let handle: PiChildHandle;
      try {
        handle = this._spawnPiChild(agentDir, agentDir);
      } catch {
        removePiAgentDir(agentDir);
        return;
      }
      const c = handle.child as ChildProcess & { unref?: () => void };
      c.unref?.();
      for (const stream of [c.stdin, c.stdout, c.stderr] as Array<{ unref?: () => void } | null | undefined>) stream?.unref?.();
      this._warm.push(handle);
    }
  }

  private _takeWarm(): PiChildHandle | undefined {
    while (this._warm.length > 0) {
      const handle = this._warm.shift()!;
      const c = handle.child;
      if (handle.exited || c.exitCode !== null || c.signalCode !== null) continue;
      handle.taken = true;
      (c as ChildProcess & { ref?: () => void }).ref?.();
      for (const stream of [c.stdin, c.stdout, c.stderr] as Array<{ ref?: () => void } | null | undefined>) stream?.ref?.();
      return handle;
    }
    return undefined;
  }

  /** Same shape/reason as `ClaudeAgentSdkGatewayClient.bindEventSink` — see that method's own doc. */
  bindEventSink(sink: EventSink): void {
    this._eventSink = sink;
  }

  /** slice (g): same shape/reason as `ClaudeAgentSdkGatewayClient.bindResolveMcp` — late-bound
   *  because the gateway is constructed in `composeConfig()`, before `createServer()` builds the
   *  asset catalog. Wired automatically by server.ts's existing structural `BindableGateway` check
   *  (`bindable?.bindResolveMcp?.(...)`) — no server.ts change needed, the same seam `bindEventSink`
   *  above already rides. */
  bindResolveMcp(resolve: ResolveMcpFn): void {
    (this._config as { resolveMcp?: ResolveMcpFn }).resolveMcp = resolve;
  }

  async invoke(req: {
    prompt: string; opts: AgentOpts; runId: string; agentId: string; signal?: AbortSignal; workspace?: string;
    assets?: { roots: { workflow: string; global: string }; declared: { skills: string[]; mcp: string[] }; workflow: string };
    attachments?: LoadedAttachment[];
    onHarness?: (h: HarnessDescriptor, applied?: EffortApplied) => Promise<void>;
    onEvent?: (ev: TranscriptEvent) => void | Promise<void>;
    onUsage?: (cumulative: Tokens) => void;
    caps?: Caps;
  }): Promise<GatewayResult> {
    const ref = req.opts.model;
    const parsed = ref !== undefined ? parseModelRef(ref) : undefined;
    if (ref === undefined || !parsed) {
      return { ok: false, provider: 'unknown', reason: 'terminal', retryable: false, transport: 'pi', detail: `INTERNAL_ERROR: no valid model ref reached the pi gateway (got ${JSON.stringify(ref)}) — admission should have refused this dispatch` };
    }
    if (parsed.provider === 'anthropic') {
      // Defense in depth: admission (checkModelRef's harnessProviders gate) already refuses this
      // before a run ever reaches a gateway. A direct test construction or a future admission bug
      // must still fail closed here, never silently dispatch to a provider pi is not permitted to use.
      return { ok: false, provider: 'anthropic', reason: 'terminal', retryable: false, transport: 'pi', detail: 'PROVIDER_UNSUPPORTED_BY_HARNESS: the pi gateway never dispatches anthropic/* — this should have been refused at admission' };
    }
    if (req.signal?.aborted) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: 'aborted by caller before dispatch (run suspended or stopped)' };
    }
    const attachments = req.attachments ?? [];
    if (attachments.length > 0 && req.opts.keepSession === true) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: 'ATTACHMENT_UNSUPPORTED_BY_HARNESS: attachments cannot be combined with keepSession — a kept conversation would carry them into every later turn' };
    }
    // ollama's OpenAI-compatible endpoint takes images only
    const notForOllama = parsed.provider === 'ollama' ? attachments.filter((a) => a.kind !== 'image') : [];
    if (notForOllama.length > 0) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `ATTACHMENT_UNSUPPORTED_BY_HARNESS: an ollama model takes image attachments only — ${notForOllama.map((a) => `${a.path} (${a.kind})`).join(', ')} needs an openrouter/* model` };
    }
    const workspace = req.workspace ?? process.cwd();

    // `keepSession`: continue this run + label's conversation when one is open and idle with the same
    // settings; otherwise this call opens one (or, while one is busy, runs on its own).
    let keep: KeepRequest | undefined;
    const keepLabel = req.opts.keepSession === true && typeof req.opts.label === 'string' && req.opts.label !== '' ? req.opts.label : undefined;
    if (keepLabel !== undefined) {
      const key = `${req.runId}\u0000${keepLabel}`;
      const fingerprint = keepFingerprint(req, workspace);
      const open = this._sessions.get(key);
      const cap = this._config.maxKeptSessions ?? MAX_KEPT_SESSIONS;
      const full = open === undefined && this._sessions.size + this._opening.size >= cap;
      if (this._opening.has(key) || open?.busy === true || full) {
        this._eventSink({ kind: 'agent.pi_session', runId: req.runId, agentId: req.agentId, label: keepLabel, outcome: 'bypassed', turn: open?.turns ?? 0, reason: full ? `${cap} conversations are already open` : 'the conversation is busy' });
      } else {
        if (open !== undefined && (open.fingerprint !== fingerprint || open.handle.exited)) {
          this._closeSession(open, 'dropped', open.handle.exited ? 'its child exited' : 'this call has different settings');
        } else if (open !== undefined) {
          const continued = await this._continueSession(open, req, parsed);
          if (continued !== undefined) return continued;
        }
        keep = { key, label: keepLabel, fingerprint, adopted: new Set() };
        this._opening.add(key);
      }
    }
    try {
      return await this._invokeFresh(req, parsed, workspace, keep);
    } finally {
      if (keep) this._opening.delete(keep.key);
    }
  }

  private async _invokeFresh(
    req: Parameters<PiGatewayClient['invoke']>[0],
    parsed: NonNullable<ReturnType<typeof parseModelRef>>,
    workspace: string,
    keep: KeepRequest | undefined,
  ): Promise<GatewayResult> {
    // review R2-1: the WHOLE agentDir-parent-plus-per-dispatch-dir build is wrapped here — a prior
    // iteration called `buildPiAgentDir()` with no try/catch at all, so any mkdir/chmod/lstat/mkdtemp
    // failure (e.g. AGENTDIR_UNAVAILABLE from `verifyPrivateDir`) escaped `invoke()` as a rejected
    // promise instead of the typed `GatewayResult` every OTHER refusal in this method returns.
    let agentDirParent: string;
    let agentDir: string;
    try {
      agentDirParent = piAgentDirParent(this._config.confinement?.workRoot);
      agentDir = buildPiAgentDirIn(agentDirParent);
    } catch (err) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `AGENTDIR_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}` };
    }
    // review round 3, R3-1: the SAME shape, SAME reasoning, for a per-dispatch TMPDIR scratch — a
    // SEPARATE try/catch (not folded into the one above) so a failure here is reported with its own
    // distinct code (`TMPDIR_SCRATCH_UNAVAILABLE`) rather than being misread as an agentDir problem.
    let tmpDirParent: string;
    let tmpDir: string;
    try {
      tmpDirParent = piTmpDirParent(this._config.confinement?.workRoot);
      tmpDir = buildPiAgentDirIn(tmpDirParent);
    } catch (err) {
      removePiAgentDir(agentDir);
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `TMPDIR_SCRATCH_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}` };
    }
    // Issue #144: a THIRD private per-dispatch directory, the SAME verified-parent shape again —
    // deliberately NOT nested under `tmpDir` (which is on BOTH `allowRead` and `allowWrite` for
    // confined Bash, since it is also `CLAUDE_CODE_TMPDIR`'s own scratch) and NOT nested under
    // `agentDir` either. A declared skill's materialized copy must be READABLE but never WRITABLE to
    // this dispatch's own Bash — only a SIBLING of both, under its own verified parent (which is on
    // `denyRead` for every OTHER dispatch, same as `agentDirParent`/`tmpDirParent` already are), lets
    // `allowRead`-only (never `allowWrite`) express that. Created ONLY when a skill name was actually
    // declared — the common case (no skill) pays no extra mkdir/mkdtemp/chmod/rm per dispatch.
    let skillDirParent: string | undefined;
    let skillDir: string | undefined;
    if (req.assets !== undefined && req.assets.declared.skills.length > 0) {
      try {
        skillDirParent = piSkillDirParent(this._config.confinement?.workRoot);
        skillDir = buildPiAgentDirIn(skillDirParent);
      } catch (err) {
        removePiAgentDir(agentDir);
        removePiAgentDir(tmpDir);
        return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `SKILL_DIR_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    try {
      return await this._invokeWithWorkspace(req, parsed, workspace, agentDir, agentDirParent, tmpDir, tmpDirParent, skillDir, skillDirParent, keep);
    } finally {
      // A kept conversation that opened took its directories over; it removes them when it closes.
      if (!keep?.adopted.has(agentDir)) removePiAgentDir(agentDir);
      if (!keep?.adopted.has(tmpDir)) removePiAgentDir(tmpDir);
      if (skillDir !== undefined && !keep?.adopted.has(skillDir)) removePiAgentDir(skillDir);
    }
  }

  /** Split out of `invoke()` purely so `agentDir`'s cleanup (above) is a single `finally` around
   *  EVERY exit path of the rest of this method (every early refusal return, every attempt in the
   *  retry loop, success or failure) — never duplicated per return site. */
  private async _invokeWithWorkspace(
    req: {
      prompt: string; opts: AgentOpts; runId: string; agentId: string; signal?: AbortSignal; workspace?: string;
      assets?: { roots: { workflow: string; global: string }; declared: { skills: string[]; mcp: string[] }; workflow: string };
      attachments?: LoadedAttachment[];
      onHarness?: (h: HarnessDescriptor, applied?: EffortApplied) => Promise<void>;
      onEvent?: (ev: TranscriptEvent) => void | Promise<void>;
      onUsage?: (cumulative: Tokens) => void;
      caps?: Caps;
    },
    parsed: NonNullable<ReturnType<typeof parseModelRef>>,
    workspace: string,
    agentDir: string,
    agentDirParent: string,
    tmpDir: string,
    tmpDirParent: string,
    skillDir: string | undefined,
    skillDirParent: string | undefined,
    keep?: KeepRequest,
  ): Promise<GatewayResult> {
    // Project configuration another agent (or Bash on an unconfined host) left in the workspace is
    // removed before this child can ever be spawned — the SAME `sweepPlantedConfig`/
    // `PROJECT_CONFIG_PATHS` the sdk gateway uses (bash-confinement.ts), byte-identical to master.
    // review M1/B1 (reverted): this comment used to claim the swept set now ALSO covers `.pi`/
    // `.pi-agent-dir`/`.agents` — false since the revert (bash-confinement.ts's own
    // PROJECT_CONFIG_PATHS doc comment has the full story: pi's full-control ResourceLoader never
    // discovers those paths at all, so sweeping them bought no security and broke the sdk gateway's
    // own byte-identical contract). Unremovable (of the UNCHANGED set) -> refuse, never load it.
    let plantedConfigRemoved: string[] = [];
    try {
      plantedConfigRemoved = sweepPlantedConfig(workspace);
    } catch (err) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `PLANTED_CONFIG_UNREMOVABLE: ${(err as Error).message} in the run workspace — refusing to start an agent that would load it` };
    }
    // Issue #148: pre-creates every `PROJECT_CONFIG_MOUNT_TARGETS` entry still missing under
    // `workspace`, BEFORE this dispatch's child (and its Bash tool calls) can start — so two Bash
    // calls pi-agent-core runs concurrently in one turn never race bwrap's lazy mount-point creation
    // for the same still-missing denyWrite destination (e.g. `.claude/launch.json`). Scoped to the
    // pi gateway only: pi's own ResourceLoader never reads `.claude/*` as config (see the comment
    // just above), so pre-creating these as empty placeholders here changes nothing pi itself loads
    // — unlike the sdk gateway, where the real Claude CLI DOES load `.claude/settings.json` as
    // project config, and pre-creating it empty ahead of that load (rather than leaving it absent, as
    // today) would be a behavior change this fix has not verified is safe there. Run AFTER the sweep
    // above, matching `prepareReadonlyMountTargets`'s own ordering.
    try {
      prepareDispatchMountTargets(workspace);
    } catch (err) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `DISPATCH_MOUNT_PREP_FAILED: ${(err as Error).message} in the run workspace — refusing to start an agent whose Bash denyWrite mount points could not be prepared` };
    }
    if (plantedConfigRemoved.length > 0) {
      this._eventSink({ kind: 'agent.planted_config_removed', runId: req.runId, agentId: req.agentId, attempt: 1, root: workspace, removed: plantedConfigRemoved });
    }

    // issue #150: `false` ONLY on an explicit "this endpoint has no reasoning dial" catalog pin
    // (`Caps.reasoning === false`, e.g. openrouter/openai/gpt-4.1's `supported_parameters` omitting
    // 'reasoning') — undefined/'unknown' (no pin, or the catalog said nothing) keeps the pre-#150
    // default of assuming support, so a reasoning-capable model whose catalog row never declared
    // `supported_parameters` never silently loses its effort dial. This is the WIRE-ATTEMPT decision
    // only (whether the child's model registration puts `reasoning:true` on pi-ai's model object at
    // all) — `effortApplied`'s own REPORT of whether it landed is a separate, stricter question
    // (`reasoningConfirmed` below), on purpose: attempting it for an undeclared model is a reasonable
    // bet, CLAIMING it worked is not, until the catalog actually says so.
    const reasoningSupported = req.caps?.reasoning !== false;
    // issue #153 L3: `effortApplied` must agree with `models_list`'s own `effortAppliedOnTransport`
    // (model-catalog.ts's `e.capabilities?.reasoning?.supported === true`, and the sdk gateway's own
    // `wireEffort()`/`UNKNOWN_CAPS` — both already treat undefined/'unknown' as NOT confirmed, never
    // as `applied:true`) — strict `=== true`, not `!== false`. Before this fix, `reasoningSupported`
    // above (deliberately permissive, for the wire attempt) was reused for this report too, so an
    // UNKNOWN-reasoning model's `run_agent_log.harness.effortApplied` claimed `applied:true` while
    // the SAME model's `models_list` row reported `effortAppliedOnTransport:false` — two opinions
    // about one fact. `reasoningConfirmed` is that one fact, read the same strict way everywhere.
    const reasoningConfirmed = req.caps?.reasoning === true;
    const model: PiChildConfig['model'] =
      parsed.provider === 'ollama'
        ? { provider: 'ollama', model: parsed.model, baseUrl: this._config.ollamaBaseUrl ?? process.env['OLLAMA_BASE_URL'] ?? 'http://localhost:11434' }
        : { provider: 'openrouter', model: parsed.model, reasoningSupported };
    // TASK-261: `resolveOpenrouterKey` now takes the full `SecretSource` shape (DES-265) — same tiny
    // adapter pattern as the MCP `secretSource` below (this._config.secretSource only ever declares
    // `.resolve()`; `.names()` is never reachable from this path either).
    const apiKey = parsed.provider === 'openrouter'
      ? resolveOpenrouterKey({ resolve: (name: string) => this._config.secretSource?.resolve(name), names: () => [] })
      : undefined;
    if (parsed.provider === 'openrouter' && apiKey === undefined) {
      return { ok: false, provider: 'openrouter', reason: 'terminal', retryable: false, transport: 'pi', detail: 'OPENROUTER_AUTH_MISSING: no OpenRouter API key in the secret store (RWE_SECRET_OPENROUTER_API_KEY) or OPENROUTER_API_KEY env' };
    }

    // spec "Tool mapping": the engine tool surface for this call (opts.allowedTools, '[]' honored,
    // defaultAllowedTools otherwise) — mapped to pi names BEFORE a child is ever spawned.
    const requestedTools = req.opts.allowedTools ?? this._config.defaultAllowedTools ?? DEFAULT_ALLOWED_TOOLS;
    const mapped = mapTools(requestedTools);
    if (!mapped.ok) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `TOOL_UNSUPPORTED_BY_HARNESS: ${mapped.unmapped.join(', ')} ${mapped.unmapped.length === 1 ? 'has' : 'have'} no mapping under the pi harness — only Read/Write/Edit/Bash/Grep/Glob/LS are supported` };
    }

    // spec "MCP": resolve declared MCP servers through the SAME shared resolver the sdk gateway uses
    // (`${secret:NAME}`/`${run:dir}`/`${run:id}` substitution — mcp-config-resolver.ts) — no second
    // implementation to drift. Owner 19.5.3 parity: a name that cannot be resolved lands in `missing`
    // and the run PROCEEDS (never a refusal) — `materializeAssets` folds skill-missing and mcp-missing
    // into the same list.
    let mcpConfigs: Record<string, McpServerConfig> = {};
    let materialized: { skills: string[]; mcp: string[]; missing: string[] } | undefined;
    if (req.assets !== undefined) {
      try {
        // `PiGatewayConfig.secretSource` only ever had `.resolve()` (the pre-existing OpenRouter-key
        // lookup) — `resolveMcpConfigs`'s shared `secretSource` param wants the full `SecretSource`
        // (it never calls `.names()` either, but the TYPE is shared verbatim with the sdk gateway, by
        // design, so it is not narrowed just for this one caller). A tiny adapter, not a cast: `.names()`
        // is never reachable from this path (`resolveConfig` never calls it), so a stub is honest.
        const secretSource: SecretSource | undefined = this._config.secretSource !== undefined
          ? { resolve: (name: string) => this._config.secretSource!.resolve(name), names: () => [] }
          : undefined;
        const mcpResolved = await resolveMcpConfigs({ resolveMcp: this._config.resolveMcp, secretSource }, req.assets.workflow, req.assets.declared.mcp, req.runId, workspace);
        mcpConfigs = mcpResolved.configs;
        // Issue #144: materialize into THIS dispatch's own private `skillDir` (never the run
        // workspace, and never `tmpDir` either — `tmpDir` is on BOTH `allowRead`/`allowWrite` for
        // confined Bash, since it also backs `CLAUDE_CODE_TMPDIR`; `skillDir` is a SEPARATE sibling,
        // granted `allowRead`-ONLY below, so this dispatch's own Bash can run a skill's exec:true
        // file but never modify the materialized copy). `skillDir` is `undefined` exactly when no
        // skill was declared (`invoke()` above) — the `?? workspace` fallback is never actually
        // written to in that case (the loop over `declared.skills` is empty), only a placeholder
        // satisfying `materializeAssets`'s required string param.
        materialized = await materializeAssets(req.assets.roots, skillDir ?? workspace, req.assets.declared, async () => mcpResolved);
      } catch (err) {
        // Fail-loud contract (mcp-config-resolver.ts's own doc): an unresolved `${secret:...}` handle
        // on a provisioned MCP server is a clear, typed error — never a silent partial dispatch.
        return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: err instanceof Error ? err.message : String(err) };
      }
    }

    // spec "Skills" / research doc §4 "Requires read in the tool set": pi puts the skills listing
    // into the system prompt only when the dispatch's tool set includes a way to open SKILL.md — read
    // directly by `read.js:system-prompt.js`'s own `skillFileReadTool = ["read","bash"].find(tool =>
    // selectedTools.includes(tool))`, confirmed by reading the installed package (NOT identity/
    // instanceof against pi's built-ins — a name match against OUR custom tool names, which is why
    // our own `read`/`bash` names satisfy it exactly like pi's built-ins would). A dispatch with
    // NEITHER tool therefore materializes a skill the model is never even told exists (no separate
    // Skill tool exists on pi, unlike the sdk gateway) — refused clearly rather than silently shipping
    // dead weight (decided + documented, spec "Skills": "decide and document"; the alternative
    // considered was auto-adding a jailed read scoped to the skill dir, rejected for v1 as a second,
    // narrower read-tool definition with different containment semantics than the one real `read`
    // tool everywhere else in this file — not worth the surface for v1).
    if ((materialized?.skills.length ?? 0) > 0 && !mapped.piNames.includes('read') && !mapped.piNames.includes('bash')) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: `SKILL_REQUIRES_READ_TOOL: ${materialized!.skills.join(', ')} ${materialized!.skills.length === 1 ? 'was' : 'were'} materialized but this dispatch's tool set has neither 'read' nor 'bash' — pi only lists a skill in its system prompt when one of those two tools is present (no separate Skill tool exists on pi); add Read or Bash to allowedTools, or drop the skill` };
    }

    // spec "Bash" / issue #78(c) parity: bash:'readonly' is only ever dispatched with the kernel
    // enforcing it — refused BEFORE any child is spawned, the same shape as the sdk gateway.
    const bashRefusal = readonlyBashRefusal({ bash: req.opts.bash, tools: requestedTools, posture: this._config.confinementPosture, root: workspace });
    if (bashRefusal !== null) {
      return { ok: false, provider: parsed.provider, reason: 'terminal', retryable: false, transport: 'pi', detail: bashRefusal };
    }

    // spec "Confinement posture": sandbox is built ONLY when this engine measured `confined` at boot
    // (the pi-path probe — a SEPARATE measurement from the sdk gateway's own) — absent, the child's
    // bash tool runs unwrapped, never a claimed confinement with no evidence (session-runner.ts's
    // own `config.sandbox !== undefined` branch).
    let sandbox: PiChildSandboxConfig | undefined;
    if (this._config.confinementPosture === 'confined' && mapped.piNames.includes('bash')) {
      // review round 4 (R4-2, owner ruling): a WARNING, never a refusal — see `HOST_SHARED_TMPDIR`'s
      // own doc (bash-confinement.ts) for the full "why" dropping the round-3 refusal is safe
      // (denyWrite, now built into buildBashConfinement() itself per issue #131, already closes the
      // one channel that mattered, even under TOCTOU). Checked BEFORE building the sandbox config
      // purely so the warning always fires regardless of what buildBashConfinement() returns.
      if (hostSharedTmpdirPresent()) {
        this._eventSink({ kind: 'agent.host_shared_tmpdir_present', runId: req.runId, agentId: req.agentId, attempt: 1, path: HOST_SHARED_TMPDIR });
      }
      const settings = buildBashConfinement({
        root: workspace,
        grantedHostPaths: this._config.confinement?.allowHostPaths ?? [],
        protectedFiles: this._config.confinement?.protectedFiles ?? [],
        workRoot: this._config.confinement?.workRoot,
        homeDir: this._config.confinement?.homeDir ?? process.env['HOME'],
        allowReadPaths: this._config.confinement?.allowReadPaths ?? [],
        ...(req.opts.bash === 'readonly' ? { bashMode: 'readonly' as const } : {}),
        // issue #159 B8 follow-up: mirror the sdk gateway's own buildBashConfinement call
        // (claude-agent-sdk-client.ts) — deny the host-shared CLI scratch `/tmp/claude-<uid>` for
        // reads. Unconditional (unlike the sdk gateway's `cliScratch !== undefined` guard): every
        // pi dispatch already has its own per-dispatch tmpDir below (CLI_SCRATCH_DIR's pi
        // equivalent), so there is never a case where pi itself needs the shared scratch.
        sharedCliScratch: sharedCliScratch(tmpdir(), process.getuid?.()),
      });
      const ripgrepOverride = (this._config.resolveRipgrepOverride ?? resolveRipgrepOverride)();
      const fs = settings.filesystem as PiChildSandboxConfig['filesystem'];
      sandbox = {
        // review M4: deny the WHOLE agentDir PARENT (every dispatch's agentDir lives under it), not
        // just this dispatch's own subdirectory — a confined Bash's deny-by-default reads are scoped
        // to explicitly denied directories, so denying only "mine" left every sibling dispatch's
        // agentDir (and its mcp.log, which can carry another run's MCP-server-controlled data)
        // readable by anyone sharing os.tmpdir(). agentDir itself is never in `allowRead`/
        // `allowWrite` to begin with; this is the actual control, not belt-and-suspenders.
        // review R2-1: the ALREADY-VERIFIED parent `invoke()` computed once for this dispatch —
        // never recomputed here (which would mean a second mkdir/chmod/lstat round trip per
        // dispatch for no benefit; the value is identical either way, since both reads resolve the
        // SAME `confinement.workRoot`).
        // review round 3, R3-1: `tmpDirParent` denied the same way as `agentDirParent` — one
        // dispatch's TMPDIR scratch must not be readable from another's confined Bash.
        //
        // Denying `tmpDirParent` for READ alone is not enough to make `tmpDir` itself usable (found
        // live, via cmd-drive.mts): srt's write policy is a pure ALLOWLIST (nothing is writable
        // unless named in `allowWrite`, unlike the read policy's deny-by-exception model), and
        // `tmpDir` sits under `workRoot`, which is never itself in `allowWrite`. Without the two
        // lines below, `mktemp` failed with ENOENT even though `TMPDIR` correctly pointed at it — the
        // directory existed on the HOST but bwrap never bound it in at all. `allowRead` RE-OPENS this
        // dispatch's own leaf within `tmpDirParent`'s denyRead above (srt's own documented "allowRead
        // within a denied region" rule — confirmed live), so a SIBLING dispatch's `d-*` directory
        // stays invisible while this one is fully usable.
        //
        // `/tmp/claude` is deliberately NOT in `denyRead` here — see `HOST_SHARED_TMPDIR`'s own doc
        // (bash-confinement.ts) for why that would be a no-op (srt's unconditional write-bind for it
        // wins over a later read-deny mask), and `hostSharedTmpdirPresent()`, called above, only
        // warns rather than trying to fix that (round 4 owner ruling). `denyWrite` DOES still work
        // against that same unconditional bind (confirmed live, including under TOCTOU — round 4)
        // and is the actual control: it makes an existing `/tmp/claude` read-only, never a write
        // channel between runs. Issue #131: `fs.denyWrite` already carries `HOST_SHARED_TMPDIR` —
        // `buildBashConfinement()` itself puts it there now, for both gateways — so this no longer
        // appends it a second time (it used to, before the fix moved into the shared builder).
        // Issue #144: `skillDir` (when one was built — a declared skill this dispatch materialized)
        // goes on `allowRead` ONLY, never `allowWrite` — the one asymmetry `tmpDir` above does not
        // have, deliberately: a skill's own exec:true file (issue #105) must still run from inside
        // it, but confined Bash may not modify the materialized copy. `skillDirParent` joins
        // `denyRead` the same way `agentDirParent`/`tmpDirParent` already do, so a sibling dispatch's
        // own skill materialization stays invisible regardless.
        filesystem: {
          ...fs,
          allowRead: [...fs.allowRead, tmpDir, ...(skillDir !== undefined ? [skillDir] : [])],
          allowWrite: [...fs.allowWrite, tmpDir],
          denyRead: [...fs.denyRead, agentDirParent, tmpDirParent, ...(skillDirParent !== undefined ? [skillDirParent] : [])],
        },
        credentials: settings.credentials as PiChildSandboxConfig['credentials'],
        ripgrepOverride,
      };
    }

    // spec "Effort": effort maps directly onto pi's thinkingLevel (session-runner.ts). applied:true
    // is claimed ONLY where VERIFIED — openrouter's reasoning.effort field was confirmed on the real
    // outbound wire through the full session path in this iteration's own real-tier evidence
    // (tests/acceptance/pi-harness-openrouter-fake-server.test.ts), stronger than pi-spike-report.md
    // S8's raw completeSimple() check. ollama has no reasoning dial at all (PROVIDER_CAPS.ollama.effort
    // is null) — effort is accepted but never reaches the wire.
    // issue #139(b): `effort` below is the EFFECTIVE effort (`effectiveEffort`'s own doc) — the
    // caller's request, or a synthesized floor level for a mandatory-reasoning openrouter model that
    // asked for none at all. Every consumer from here down (the harness record, childConfig) reads
    // this ONE resolved value, never `req.opts.effort` directly, so they can never disagree.
    const effort = effectiveEffort(req.opts.effort, parsed.provider, req.caps);
    // issue #150: `applied:true` for openrouter now additionally requires `reasoningConfirmed` —
    // before this fix, every openrouter call reported `applied:true` regardless of whether the
    // catalog said the model could even take a reasoning directive, including
    // openrouter/openai/gpt-4.1 (`supported_parameters` omits 'reasoning'). An explicit
    // `reasoningSupported:false` means the child never put a `reasoning` field on the wire at all
    // (pi-ai gates every reasoning branch on `model.reasoning`), so `applied:true` would be a claim
    // this gateway cannot back up.
    // issue #153 L3: a model the catalog said NOTHING about (`reasoning: 'unknown'`, or no pin at
    // all) is reported the SAME way as an explicit `false` — `reasoningConfirmed` (strict `=== true`)
    // — never `applied:true`, matching `models_list`'s `effortAppliedOnTransport` for this exact row.
    const effortApplied: { applied: true; param: string; restPath: string[]; value: unknown } | { applied: false; reason: string } | undefined =
      effort === undefined
        ? undefined
        : parsed.provider !== 'openrouter'
          ? { applied: false, reason: 'ollama has no reasoning dial' }
          : reasoningConfirmed
            ? { applied: true, param: 'thinkingLevel', restPath: ['reasoning', 'effort'], value: effort }
            : { applied: false, reason: req.caps?.reasoning === false ? 'model does not support reasoning' : 'model reasoning support unknown' };

    // Captured (not just dispatched) so the SECOND onHarness call below — once the child's `mcp_init`
    // event arrives with the real turn-1 tool list (issue #106 parity: `summarizeMcpInit`) — can
    // merge `mcpStatus`/`warnings` onto the SAME base descriptor, mirroring the sdk gateway's own
    // eager-then-init-refined onHarness shape.
    const baseDescriptor: HarnessDescriptor = {
      ...redactHarness({
        surfaceType: 'curated', modelName: parsed.model, provider: parsed.provider, prompt: req.prompt, curatedTools: requestedTools,
        mergedMcp: Object.keys(mcpConfigs).map((name) => ({ name })),
        skills: materialized?.skills ?? [],
      }),
      harnessVersion: PI_HARNESS_VERSION,
      // issue #138: this gateway always dispatches through the pi transport.
      transport: 'pi',
      // issue #145: pi has no separate "the model could see this skill" confirmation the way the
      // sdk gateway's CLI init message gives (claude-agent-sdk-client.ts sets `skillsExposed` from
      // that) — but the SKILL_REQUIRES_READ_TOOL refusal above already guarantees any dispatch that
      // reaches this point and materialized a skill has read or bash in its tool set, which is
      // exactly pi's own (undocumented-elsewhere, read straight off the installed package)
      // condition for listing a skill in the system prompt at all. So `materialized.skills` IS the
      // exposed-skills list here; `skillsExposed` was always `[]` before this fix (never set at
      // all, agent-executor.ts's own `descriptor.skillsExposed ?? []` fallback silently papered over
      // it).
      skillsExposed: materialized?.skills ?? [],
      ...(plantedConfigRemoved.length > 0 ? { plantedConfigRemoved } : {}),
      ...(materialized !== undefined ? { materialized } : {}),
      ...(mapped.piNames.includes('bash')
        ? { bash: { mode: (req.opts.bash === 'readonly' ? 'readonly' : 'full') as 'readonly' | 'full', enforced: this._config.confinementPosture === 'confined' } }
        : {}),
      ...(effortApplied !== undefined
        ? { effortApplied: effortApplied.applied ? { param: effortApplied.param, value: effortApplied.value } : { reason: effortApplied.reason } }
        : {}),
    };
    if (keep) {
      baseDescriptor.keptSession = { turn: 1 };
      // A later turn reports the same harness with its own prompt.
      keep.descriptorFor = (prompt: string): HarnessDescriptor => ({
        ...baseDescriptor,
        ...redactHarness({
          surfaceType: 'curated', modelName: parsed.model, provider: parsed.provider, prompt, curatedTools: requestedTools,
          mergedMcp: Object.keys(mcpConfigs).map((name) => ({ name })),
          skills: materialized?.skills ?? [],
        }),
      });
      if (effortApplied !== undefined) keep.effortApplied = effortApplied;
    }
    if (req.onHarness) {
      await req.onHarness(baseDescriptor, effortApplied);
    }

    const childConfig: PiChildConfig = {
      runId: req.runId,
      agentId: req.agentId,
      prompt: req.prompt,
      model,
      ...(apiKey !== undefined ? { apiKey } : {}),
      cwd: workspace,
      agentDir,
      tmpDir,
      systemPrompt: piSystemPrompt(req.opts),
      ...((req.attachments?.length ?? 0) > 0 ? { attachmentParts: req.attachments!.map(openAiContentPart) } : {}),
      ...(req.opts.schema !== undefined ? { schema: req.opts.schema as Record<string, unknown> } : {}),
      tools: mapped.piNames,
      protectedFiles: [...(this._config.confinement?.protectedFiles ?? [])],
      ...(sandbox !== undefined ? { sandbox } : {}),
      ...(req.opts.bash === 'readonly' ? { bashMode: 'readonly' as const } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(this._config.openrouterBaseUrl !== undefined ? { openrouterBaseUrl: this._config.openrouterBaseUrl } : {}),
      ...(Object.keys(mcpConfigs).length > 0 ? { mcp: mcpConfigs } : {}),
      // Issue #144: both paths point at the private `skillDir` (above), never the workspace and never
      // `tmpDir`. `skillReadRoots` is what lets the model's OWN `read`/`grep`/`find`/`ls` tools (jailed
      // to `cwd` by default — `assertJailed`, session-runner.ts) follow the absolute `<location>` path
      // pi's own skill-prompt rendering gives it (`formatSkillsForPrompt`) — without it, that `read`
      // call would refuse `PATH_ESCAPES_WORKSPACE` the instant the skill moved outside the workspace.
      // `skillDir` is guaranteed defined here — `(materialized?.skills.length ?? 0) > 0` can only be
      // true when `invoke()` actually built one (gated on the same `declared.skills.length > 0`).
      ...((materialized?.skills.length ?? 0) > 0
        ? {
            skillPaths: materialized!.skills.map((name) => join(skillDir!, 'skills', name)),
            skillReadRoots: [skillDir!],
          }
        : {}),
    };

    const effTimeout = resolveTimeout(req.opts.timeoutMs) ?? this._config.timeoutMs;

    // DES-249 (attemptsFor — the ONE formula every GatewayClient conformer uses, client.ts): an
    // untimed call gets exactly one attempt; a timed call gets `1 + retries`. Childconfig/sandbox/
    // onHarness above are computed ONCE (they do not vary across attempts — the sandbox POLICY and
    // the curated tool surface are facts about this call, not about which attempt is in flight), but
    // each attempt gets its OWN `agent.confinement` line (mirrors the sdk gateway's own "once per
    // ATTEMPT, not once per call" discipline — v37/DES-256) and its own spawned child.
    const attempts = attemptsFor(this._config.retries, effTimeout);
    let last: GatewayResult = { ok: false, provider: parsed.provider, reason: 'terminal', transport: 'pi', retryable: false, detail: 'INTERNAL_ERROR: attemptsFor() returned 0 — no attempt was ever made' };
    let carried: Tokens = { ...ZERO_TOKENS };
    let carriedPartial = false;
    for (let i = 0; i < attempts; i++) {
      this._eventSink({
        kind: 'agent.confinement',
        runId: req.runId,
        agentId: req.agentId,
        attempt: i + 1,
        posture: this._config.confinementPosture === 'confined' ? 'confined' : 'unconfined',
        root: workspace,
        allowWrite: sandbox?.filesystem.allowWrite ?? [],
        denyRead: sandbox?.filesystem.denyRead ?? [],
        enabled: sandbox !== undefined,
        failIfUnavailable: false,
        harnessVersion: PI_HARNESS_VERSION,
      });
      const base = carried;
      let settledThisAttempt = false;
      // issue #127 / v035 L-1 parity: snapshot `carried` per attempt and stop forwarding this
      // attempt's own onUsage once IT has settled — the exact same race `claude-agent-sdk-client.ts`'s
      // own retry loop guards against (a superseded attempt's late frame re-adding already-folded
      // tokens a second time).
      const attemptReq = req.onUsage === undefined ? req : {
        ...req,
        onUsage: (cum: Tokens) => {
          if (settledThisAttempt) return;
          req.onUsage!(addTokens(base, cum));
        },
      };
      last = await this._dispatchOnce(childConfig, parsed.provider, attemptReq, effTimeout, { attempt: i + 1, attempts, baseDescriptor }, keep);
      settledThisAttempt = true;
      if (last.ok) {
        const total = addTokens(carried, normalizeTokens(last.tokens));
        return carriedPartial ? { ...last, tokens: total, partial: true } : { ...last, tokens: total };
      }
      if (last.tokens) {
        carried = addTokens(carried, normalizeTokens(last.tokens));
        if (last.partial === true) carriedPartial = true;
      }
      if (!last.ok && last.retryable === false) break;
      if (req.signal?.aborted) break;
    }
    // issue #152: `carriedPartial` alone (not just a non-zero sum) must still surface the merged
    // tokens/partial — a timeout/abort attempt now ALWAYS reports `partial:true` even when its own
    // known figure is 0 (see `_dispatchOnce`'s own doc below), so a call whose every attempt timed
    // out with nothing streamed must still come back `partial:true` rather than silently matching
    // the pre-#152 "never dispatched" shape (which has no `partial` at all). `carried` itself is
    // still the right tokens figure either way (0 when every attempt really did stream nothing).
    if (!last.ok && (carried.input + carried.output + carried.cacheRead + carried.cacheWrite > 0 || carriedPartial)) {
      return carriedPartial ? { ...last, tokens: carried, partial: true } : { ...last, tokens: carried };
    }
    return last;
  }

  private async _dispatchOnce(
    childConfig: PiChildConfig,
    provider: string,
    req: { runId: string; agentId: string; signal?: AbortSignal; onEvent?: (ev: TranscriptEvent) => void | Promise<void>; onUsage?: (cumulative: Tokens) => void; onHarness?: (h: HarnessDescriptor, applied?: EffortApplied) => Promise<void> },
    timeoutMs: number | undefined,
    // issue #152: `attempts` (the total `attemptsFor` computed for this call, always passed by the
    // one real call site in `_invokeWithWorkspace`'s loop) names "N/M" in the timeout/abort detail
    // below — `attempt` alone could not say whether this was the LAST attempt or one of several.
    mcpCtx?: { attempt: number; attempts: number; baseDescriptor: HarnessDescriptor },
    keep?: KeepRequest,
  ): Promise<GatewayResult> {
    // A warm child (already past pi's ~1.1 s import) when one is ready, else a child of our own. A
    // warm child runs in the agentDir it was born with (see `PiChildHandle`), removed when this
    // attempt ends; the dispatch's own agentDir is then simply unused (`invoke()` still removes it).
    const warm = this._takeWarm();
    const handle = warm ?? this._spawnPiChild(childConfig.agentDir, childConfig.cwd);
    if (warm) childConfig = { ...childConfig, agentDir: warm.agentDir };
    if ((this._config.warmPool ?? 0) > 0) {
      this._eventSink({ kind: 'agent.pi_child', runId: req.runId, agentId: req.agentId, attempt: mcpCtx?.attempt ?? 1, warm: warm !== undefined });
    }
    this._refillWarm();
    try {
      if (keep) return await this._openSession(handle, childConfig, provider, req, timeoutMs, mcpCtx, keep);
      return await this._runPiChild(handle, childConfig, provider, req, timeoutMs, mcpCtx);
    } finally {
      if (warm && !keep?.adopted.has(warm.agentDir)) removePiAgentDir(warm.agentDir);
    }
  }

  /** The opening turn of a `keepSession` conversation: the child gets `keep:true` and is left
   *  running after a successful turn, registered under its run + label. A failed opening turn closes
   *  it again (the caller's retry loop may open another). */
  private async _openSession(
    handle: PiChildHandle,
    childConfig: PiChildConfig,
    provider: string,
    req: Parameters<PiGatewayClient['_runPiChild']>[3],
    timeoutMs: number | undefined,
    mcpCtx: { attempt: number; attempts: number; baseDescriptor: HarnessDescriptor } | undefined,
    keep: KeepRequest,
  ): Promise<GatewayResult> {
    const config: PiChildConfig = { ...childConfig, keep: true };
    const { apiKey: _key, ...withoutKey } = config;
    const child = handle.child;
    const session: PiKeptSession = {
      key: keep.key, runId: req.runId, label: keep.label, fingerprint: keep.fingerprint, handle,
      rl: createInterface({ input: child.stdout! }),
      childConfig: withoutKey,
      dirs: [config.agentDir, config.tmpDir, ...(config.skillReadRoots ?? [])],
      descriptor: mcpCtx?.baseDescriptor ?? ({} as HarnessDescriptor),
      descriptorFor: keep.descriptorFor ?? (() => mcpCtx?.baseDescriptor ?? ({} as HarnessDescriptor)),
      ...(keep.effortApplied !== undefined ? { effortApplied: keep.effortApplied } : {}),
      turns: 0, seq: 0, busy: true, closed: false,
    };
    session.rl.on('line', (line) => session.onLine?.(line));
    child.once('exit', () => {
      if (child.pid !== undefined) {
        try { this._cliLifecycle.killGroup({ pid: child.pid }); } catch { /* group already gone */ }
      }
    });
    // Registered while its first turn runs, so the run's end can find and close it.
    const replaced = this._sessions.get(keep.key);
    if (replaced !== undefined) this._closeSession(replaced, 'dropped', 'replaced by a new conversation');
    this._sessions.set(keep.key, session);
    const result = await this._runPiChild(handle, config, provider, req, timeoutMs, mcpCtx, { session, line: JSON.stringify(config) });
    session.busy = false;
    if (result.ok && !session.closed) {
      session.turns = 1;
      for (const dir of session.dirs) keep.adopted.add(dir);
      this._eventSink({ kind: 'agent.pi_session', runId: req.runId, agentId: req.agentId, label: keep.label, outcome: 'opened', turn: 1 });
      this._armIdle(session);
      return result;
    }
    if (session.closed) {
      // The run ended while the opening turn ran: finish closing (its directories go with the child).
      for (const dir of session.dirs) keep.adopted.add(dir);
      this._finishClose(session);
      return result;
    }
    // Not adopted: `invoke()` removes its directories as for any other call.
    this._closeSession(session, 'dropped', `the opening turn did not succeed (${result.ok ? 'closed' : result.reason})`, { keepDirs: true });
    return result;
  }

  /** A later turn of an open, idle conversation. Returns undefined when the turn failed in a way the
   *  caller should answer with a fresh conversation instead (the old one is dropped either way). */
  private async _continueSession(
    session: PiKeptSession,
    req: Parameters<PiGatewayClient['invoke']>[0],
    parsed: NonNullable<ReturnType<typeof parseModelRef>>,
  ): Promise<GatewayResult | undefined> {
    session.busy = true;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    const turn = session.turns + 1;
    const descriptor: HarnessDescriptor = { ...session.descriptorFor(req.prompt), keptSession: { turn } };
    if (req.onHarness) await req.onHarness(descriptor, session.effortApplied);
    const timeoutMs = resolveTimeout(req.opts.timeoutMs) ?? this._config.timeoutMs;
    const line = JSON.stringify({ t: 'prompt', prompt: req.prompt } satisfies PiChildPromptLine);
    const result = await this._runPiChild(session.handle, session.childConfig, parsed.provider, req, timeoutMs, { attempt: 1, attempts: 1, baseDescriptor: descriptor }, { session, line });
    session.busy = false;
    if (session.closed) {
      this._finishClose(session);
      return result;
    }
    if (result.ok) {
      session.turns = turn;
      this._eventSink({ kind: 'agent.pi_session', runId: req.runId, agentId: req.agentId, label: session.label, outcome: 'continued', turn });
      this._armIdle(session);
      return result;
    }
    this._closeSession(session, 'dropped', `turn ${turn} did not succeed (${result.reason})`);
    // Same rule as the ordinary retry loop: only a retryable failure of a call that may retry gets a
    // second try, here as a fresh conversation (without the earlier turns, which the event records).
    if (req.signal?.aborted || result.retryable === false || attemptsFor(this._config.retries, timeoutMs) <= 1) return result;
    return undefined;
  }

  private _armIdle(session: PiKeptSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => this._closeSession(session, 'closed', 'idle'), KEPT_SESSION_IDLE_MS);
    session.idleTimer.unref?.();
  }

  /** Ends a kept conversation. An idle one is finished at once; one whose turn is in flight is
   *  finished by that turn when it returns. */
  private _closeSession(session: PiKeptSession, outcome: 'dropped' | 'closed', reason: string, opts: { keepDirs?: boolean } = {}): void {
    if (session.closed) return;
    session.closed = true;
    if (this._sessions.get(session.key) === session) this._sessions.delete(session.key);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    this._eventSink({ kind: 'agent.pi_session', runId: session.runId, label: session.label, outcome, turn: session.turns, reason });
    if (opts.keepDirs) session.dirs = [];
    if (!session.busy) this._finishClose(session);
  }

  /** Closes stdin (the child disposes its session and exits), kills it if it does not, and removes
   *  its directories once it is gone. */
  private _finishClose(session: PiKeptSession): void {
    session.rl.close();
    const child = session.handle.child;
    const pid = child.pid;
    const cleanup = (): void => {
      for (const dir of session.dirs) removePiAgentDir(dir);
      if (pid !== undefined) sweepSrtMuxSockets(pid);
    };
    if (session.handle.exited || child.exitCode !== null || child.signalCode !== null) {
      cleanup();
      return;
    }
    child.once('exit', cleanup);
    try { child.stdin?.end(); } catch { /* already closed */ }
    const kill = setTimeout(() => {
      killDescendantsBestEffort(pid);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, KEPT_SESSION_EXIT_GRACE_MS);
    kill.unref?.();
    child.once('exit', () => clearTimeout(kill));
  }

  /** Waits for a kept turn to end: its `final`/`error` (reported through `session.turnDone`), or the
   *  child exiting (killed on timeout/abort, or crashed). */
  private _awaitKeptTurn(session: PiKeptSession, settled: () => boolean): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return new Promise((resolve) => {
      const child = session.handle.child;
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => finish({ code, signal });
      const finish = (r: { code: number | null; signal: NodeJS.Signals | null }): void => {
        session.turnDone = undefined;
        child.removeListener('exit', onExit);
        resolve(r);
      };
      if (settled()) { resolve({ code: null, signal: null }); return; }
      if (session.handle.exited) { resolve({ code: child.exitCode, signal: child.signalCode }); return; }
      session.turnDone = () => finish({ code: null, signal: null });
      child.once('exit', onExit);
    });
  }

  endRun(runId: string): void {
    for (const session of [...this._sessions.values()]) {
      if (session.runId === runId) this._closeSession(session, 'closed', 'the run ended or was suspended');
    }
  }

  private async _runPiChild(
    handle: PiChildHandle,
    childConfig: PiChildConfig,
    provider: string,
    req: { runId: string; agentId: string; signal?: AbortSignal; onEvent?: (ev: TranscriptEvent) => void | Promise<void>; onUsage?: (cumulative: Tokens) => void; onHarness?: (h: HarnessDescriptor, applied?: EffortApplied) => Promise<void> },
    timeoutMs: number | undefined,
    mcpCtx?: { attempt: number; attempts: number; baseDescriptor: HarnessDescriptor },
    // `keepSession`: run ONE turn of a kept conversation instead of a whole one-shot child. `line` is
    // what this turn writes (the config for the opening turn, `{t:'prompt'}` after that); stdin
    // stays open, the session's own reader routes lines here, and the turn ends at its own
    // `final`/`error` rather than at the child's exit.
    turn?: { session: PiKeptSession; line: string },
  ): Promise<GatewayResult> {
    const child = handle.child;
    // Captured now (not read off `child` again later): some fake-process test doubles clear `.pid`
    // after 'exit' fires, and the real node ChildProcess keeps it, but the sweep below must work
    // identically either way.
    const childPid = child.pid;
    const reap = (): void => {
      if (child.pid === undefined) return;
      try { this._cliLifecycle.killGroup({ pid: child.pid }); } catch { /* group already gone */ }
    };
    if (turn === undefined) child.once('exit', reap);
    // The child's whole config (including a secret API key, when present) rides on stdin, never a
    // CLI arg (argv is visible to every other process on the host via /proc) and never an env var
    // (bash-env.ts's allowlist has no provider-key entry at all — the two must never meet).
    if (turn === undefined) {
      child.stdin?.write(JSON.stringify(childConfig) + '\n');
      child.stdin?.end();
    } else {
      child.stdin?.write(turn.line + '\n');
    }

    let timedOut = false;
    const timer = timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          // Captured BEFORE any kill signal, while the tree is still fully alive — see
          // killDescendantsBestEffort's own doc.
          killDescendantsBestEffort(child.pid);
          try { child.kill('SIGTERM'); } catch { /* already gone */ }
          reap();
        }, timeoutMs)
      : undefined;
    if (turn === undefined) child.once('exit', () => { if (timer) clearTimeout(timer); });
    const onAbort = (): void => {
      killDescendantsBestEffort(child.pid);
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      reap();
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });

    let cumulative: Tokens = { ...ZERO_TOKENS };
    // issue #160 BUG-4: the CURRENT (not-yet-ended) turn's latest `usage_update` snapshot — a
    // REPLACEMENT figure, never summed (the child only ever sends the latest known total for the
    // in-progress turn, mirroring `message_end`'s own per-turn `usage`). Reset to zero whenever a
    // turn ends (`message_end`/`error`, both already fold their own usage into `cumulative`) so it
    // never double-counts a turn `message_end` already committed. `addTokens(cumulative,
    // liveInFlightUsage)` is this attempt's best honest "spent so far" figure at any moment,
    // including the instant an abort/timeout lands before the in-progress turn's own message_end —
    // previously an unconditional 0 for that common "killed mid-turn" case (see the `#152`-era doc
    // just below, which still holds for the far more common case of a provider that reports NO
    // usage at all before a turn ends).
    let liveInFlightUsage: Tokens = { ...ZERO_TOKENS };
    let settled: GatewayResult | undefined;
    // issue #153 L4: the child's own `seq` (session-runner.ts: incremented once per ASSISTANT
    // `message_end`, i.e. once per completed turn — including a tool-call turn, not just the final
    // one) — tracked here so a timeout/abort's own detail can say how far the conversation actually
    // got, instead of a blanket "no response from model" that is simply false once even one turn
    // completed. The highest `seq` seen IS the completed-turn count; never recomputed from scratch.
    let completedTurns = 0;
    // A kept conversation's `seq` counts every turn since it opened; this turn's own count starts here.
    const seqBase = turn?.session.seq ?? 0;

    const rl = turn === undefined ? createInterface({ input: child.stdout! }) : undefined;
    const onLine = (line: string): void => {
      let event: PiChildEvent;
      try { event = JSON.parse(line) as PiChildEvent; } catch { return; }
      if (event.t === 'usage_update') {
        // issue #160 BUG-4: a REPLACEMENT snapshot for the in-progress turn — never added onto
        // `cumulative` (that turn's own eventual `message_end` still carries the one complete,
        // authoritative figure and folds it in exactly once, below).
        liveInFlightUsage = event.usage;
        req.onUsage?.(addTokens(cumulative, liveInFlightUsage));
      } else if (event.t === 'message_end') {
        completedTurns = event.seq - seqBase;
        if (turn) turn.session.seq = event.seq;
        cumulative = {
          input: cumulative.input + event.usage.input,
          output: cumulative.output + event.usage.output,
          cacheRead: cumulative.cacheRead + event.usage.cacheRead,
          cacheWrite: cumulative.cacheWrite + event.usage.cacheWrite,
        };
        // This turn ended — its own usage is now committed into `cumulative`; nothing in-flight.
        liveInFlightUsage = { ...ZERO_TOKENS };
        req.onUsage?.(cumulative);
        const timing = piTurnTimingSummary(event.timing);
        void req.onEvent?.({ ts: new Date().toISOString(), kind: 'message', data: { text: event.text, role: 'assistant', ...(timing ? { timing } : {}) } });
        if (timing) this._eventSink({ kind: 'agent.pi_turn', runId: req.runId, agentId: req.agentId, seq: event.seq, kept: seqBase > 0, stopReason: event.stopReason, outputTokens: event.usage.output, ...timing });
      } else if (event.t === 'final') {
        settled = {
          ok: true, provider, model: childConfig.model.model, transport: 'pi', tokens: cumulative, content: event.text,
          ...(event.structured !== undefined ? { structuredOutput: event.structured } : {}),
        };
      } else if (event.t === 'error' || event.t === 'fatal') {
        // rest of slice (f) "Error classification": `fatal` is a child-side programming defect
        // (INTERNAL_ERROR: bad config, uncaught throw — session-runner.ts documents every ordinary
        // dispatch failure as `{t:'error'}` instead) — never worth retrying. An `error` event's
        // message is classified by `classifyPiErrorMessage` (401/403/404 -> terminal).
        const retryable = event.t === 'fatal' ? false : classifyPiErrorMessage(event.message) !== 'terminal';
        // residual fix (#127): an `error` event's OWN usage (present exactly when it came from a real
        // `stopReason:'error'` assistant message — spike S4 confirms usage is real even then) is
        // folded into `cumulative` BEFORE this attempt settles, same as every `message_end` above —
        // never silently dropped. A `fatal` event carries no usage field at all (nothing to fold).
        if (event.t === 'error') {
          const timing = piTurnTimingSummary(event.timing);
          if (timing) this._eventSink({ kind: 'agent.pi_turn', runId: req.runId, agentId: req.agentId, seq: completedTurns + seqBase + 1, kept: seqBase > 0, stopReason: 'error', outputTokens: event.usage?.output ?? 0, ...timing });
        }
        if (event.t === 'error' && event.usage !== undefined) {
          cumulative = {
            input: cumulative.input + event.usage.input,
            output: cumulative.output + event.usage.output,
            cacheRead: cumulative.cacheRead + event.usage.cacheRead,
            cacheWrite: cumulative.cacheWrite + event.usage.cacheWrite,
          };
          // This turn ended (in error) — its usage is now committed into `cumulative`.
          liveInFlightUsage = { ...ZERO_TOKENS };
          req.onUsage?.(cumulative);
        }
        settled = {
          ok: false, provider, reason: 'terminal', transport: 'pi', detail: event.message, tokens: cumulative,
          ...(retryable ? {} : { retryable: false as const }),
          ...(cumulative.input > 0 || cumulative.output > 0 ? { partial: true as const } : {}),
        };
      } else if (event.t === 'tool_call') {
        // issue #139(a): the SAME shape + ENGINE tool names the sdk gateway's own `extractEvents`
        // emits from a real `tool_use` content block (claude-agent-sdk-client.ts) — one shape, every
        // consumer (model-probe.ts's `classifyProbe` in particular checks `data.name === 'Read'`;
        // it used to see pi's lowercase `toolName` and never matched, a real false negative).
        void req.onEvent?.({ ts: new Date().toISOString(), kind: 'tool_call', data: { type: 'tool_use', id: event.toolCallId, name: engineToolName(event.toolName), input: safeParse(event.argsJson) } });
      } else if (event.t === 'tool_result') {
        void req.onEvent?.({ ts: new Date().toISOString(), kind: 'tool_result', data: { type: 'tool_result', tool_use_id: event.toolCallId, content: safeParse(event.resultJson), is_error: event.isError } });
      } else if (event.t === 'mcp_init' && mcpCtx !== undefined) {
        // Issue #106 parity, pi shape: the child's ONLY observable turn-1 signal (spike S5 — no
        // connection-status API exists) is which `mcp__<server>__*` tools are active. A synthetic
        // `mcp_servers` status is built from that same prefix match (declared.mcpServers comes off
        // the EAGER descriptor already sent, so it is exactly the server names this dispatch
        // registered) and fed through the SAME `summarizeMcpInit` the sdk gateway uses — one
        // MCP_SERVER_NOT_CONNECTED warning shape for both gateways.
        const declared = mcpCtx.baseDescriptor.mcpServers;
        // issue #145: pi's REAL sanitizer (`@earendil-works/pi-coding-agent`'s
        // `extensions/mcp/tools.js`: `` `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, '_') ``)
        // replaces EVERY character outside [A-Za-z0-9_] — including a hyphen — unlike the Claude
        // CLI's own rule (`[^A-Za-z0-9_-]`, which keeps a hyphen; see `summarizeMcpInit`'s own doc
        // comment). A hyphenated server name ('tooltest-memory') therefore produced active tool
        // names like `mcp__tooltest_memory__read_graph`, which the old (CLI-shaped) prefix never
        // matched — a real, working connection was misreported 'unknown' with a false
        // MCP_SERVER_NOT_CONNECTED warning. `hasToolsFor` now applies pi's own rule, and
        // `summarizeMcpInit`'s own prefix match (passed below) is told to use it too.
        const piSanitize = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, '_');
        const hasToolsFor = (name: string): boolean => {
          const prefixes = [`mcp__${name}__`, `mcp__${piSanitize(name)}__`];
          return event.activeTools.some((t) => prefixes.some((p) => t.startsWith(p)));
        };
        const { mcpStatus, warnings } = summarizeMcpInit(declared, {
          tools: event.activeTools,
          mcp_servers: declared.map((name) => ({ name, status: hasToolsFor(name) ? 'connected' : 'unknown' })),
        }, piSanitize);
        void req.onHarness?.({ ...mcpCtx.baseDescriptor, mcpStatus, ...(warnings.length > 0 ? { warnings } : {}) });
        for (const w of warnings) {
          const tools = mcpStatus.find((m) => m.server === w.server)?.tools.length ?? 0;
          this._eventSink({ kind: 'agent.mcp_not_connected', runId: req.runId, agentId: req.agentId, attempt: mcpCtx.attempt, server: w.server, status: w.status, tools });
        }
      }
      if (turn && settled) turn.session.turnDone?.();
    };
    if (rl) rl.on('line', onLine);
    else if (turn) turn.session.onLine = onLine;

    // issue #158 F4 (TDD, deterministic repro confirmed): the child's 'exit' event (SIGCHLD-driven)
    // and its own already-written stdout data (delivered to `rl` as the pipe drains) are two
    // independent async notification sources — resolving on 'exit' alone could conclude "no result"
    // while a 'final'/'error' line the child DID send was still sitting unparsed in the pipe, exactly
    // the "pi child exited before reporting a result (code 0, signal null)" production detail this
    // reports verbatim. A real child's stdout reaches EOF once the process exits (the kernel closes
    // its write end), so waiting for `child.stdout`'s own 'end' lets any already-arrived line get
    // parsed first. Bounded by `EXIT_STDOUT_GRACE_MS`: a backgrounded (`nohup`/`setsid`) grandchild
    // that inherited this fd (see entry.ts's own R2-2 doc) can hold it open forever, so an unbounded
    // wait would hang this dispatch on an otherwise-successful exit with a lingering descendant.
    let exitSeen: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let stdoutEnded = false;
    const exitCode: { code: number | null; signal: NodeJS.Signals | null } = turn !== undefined ? await this._awaitKeptTurn(turn.session, () => settled !== undefined) : await new Promise((resolve) => {
      let graceTimer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (graceTimer) clearTimeout(graceTimer);
        resolve(exitSeen ?? { code: null, signal: null });
      };
      const armGrace = (): void => {
        if (graceTimer || stdoutEnded) return;
        graceTimer = setTimeout(finish, EXIT_STDOUT_GRACE_MS);
        graceTimer.unref?.();
      };
      child.stdout?.once('end', () => { stdoutEnded = true; if (exitSeen) finish(); });
      child.once('exit', (code, signal) => { exitSeen = { code, signal }; if (stdoutEnded) finish(); else armGrace(); });
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    rl?.close();
    if (turn) {
      turn.session.onLine = undefined;
      if (timer) clearTimeout(timer);
    }
    req.signal?.removeEventListener('abort', onAbort);
    // residual fix (srt-mux socket leak): unconditional, before any branch below returns — every
    // path through this dispatch (settled ok, settled error, aborted, timed out, or a bare exit with
    // no event at all) may have initialized srt's mux proxy inside the child. A kept conversation's
    // child is still running here; it is swept when the conversation closes (`_closeSession`).
    if (childPid !== undefined && turn === undefined) sweepSrtMuxSockets(childPid);

    if (settled) return settled;
    // issue #152: BOTH branches below used to omit `detail` entirely and only set `partial:true` when
    // `cumulative` already held a nonzero figure — a call aborted/timed out before its first
    // `message_end` (the common case: the provider was still streaming when the kill signal landed)
    // then reported tokens:{0,0,0,0} with NO partial flag and NO detail at all. Downstream, that is
    // indistinguishable from "never dispatched" (run-manager.ts's `failureMessage` falls back to the
    // opaque "no failure detail recorded", and the bare zero reads as an exact, priced free call
    // rather than the unknown lower bound it is). Fixed by ALWAYS naming the attempt/bound in
    // `detail` (SDK-gateway parity: `claude-agent-sdk-client.ts`'s own `namedDetail` names the model/
    // provider on every timeout/terminal failure the same way) and ALWAYS setting `partial:true` on
    // these two reasons regardless of the figure — "the known spend is a lower bound, possibly 0" is
    // the one honest reading of "the provider almost certainly billed something we never observed".
    //
    // What this gateway still does NOT do, by design: no input-token ESTIMATE is built HERE. pi's
    // child->parent protocol reports a COMPLETE, authoritative usage figure only on `message_end`/
    // `error` (folded into `cumulative` above) — `liveInFlightUsage` (issue #160 BUG-4) is the one
    // exception, and only when the provider itself chose to populate `usage` on an intermediate
    // chunk of the turn still in flight when the kill signal landed (session-runner.ts's
    // `usage_update`, forwarded verbatim, never estimated client-side); most providers never do, and
    // `liveInFlightUsage` then stays ZERO_TOKENS, same as before the #152 fix. The kill signal here
    // fires with no grace window for a graceful handoff (see `killDescendantsBestEffort` above), so
    // `addTokens(cumulative, liveInFlightUsage)` below is still the only honest number THIS gateway
    // itself can report: every turn that fully ended, plus whatever the provider itself already told
    // this in-progress one.
    //
    // issue #160 BUG-4 reopen (2026-10-10 owner decision): the #152-era reasoning that USED to follow
    // here — "a client-side estimate has no schema slot to mark it not-exact, so leave it out" — is
    // REVERSED; that slot now exists (`AgentRecord.estimated`/`GatewayResult.estimated`) and IS
    // populated, just not by this gateway. `AgentExecutor.applyAbortEstimate` (agent-executor.ts) is
    // the ONE place that estimate is computed, applied gateway-neutrally to whatever `reason:'aborted'`
    // result reaches it — including this method's own `tokens: addTokens(cumulative,
    // liveInFlightUsage)` below, when that sums to zero. Keeping the estimate out of THIS file (vs.
    // duplicating it per gateway) is what makes the SDK gateway's `'aborted'` result (built by
    // `AgentExecutor._finalizeAborted`, never by a gateway itself) get the identical treatment for
    // free — see `GatewayResult`'s own doc (client.ts) and `harness-info.ts`'s pi `usage` disclosure
    // string, both updated to match.
    const attemptNum = mcpCtx?.attempt ?? 1;
    const totalAttempts = mcpCtx?.attempts ?? 1;
    const modelName = childConfig.model.model;
    // issue #153 L4: before this fix, both branches below always said "no response from model" —
    // false the instant even one turn (a tool call and its result, say) had already completed before
    // the kill signal landed. `completedTurns` (the child's own per-turn `seq`, tracked above) makes
    // this detail match what actually happened: nothing yet, or N turns in before it stopped.
    const turnsClause = completedTurns > 0
      ? `after ${completedTurns} completed turn${completedTurns === 1 ? '' : 's'} — no further response`
      : 'before the first response';
    if (req.signal?.aborted) {
      return {
        ok: false, provider, reason: 'aborted', transport: 'pi', tokens: addTokens(cumulative, liveInFlightUsage), partial: true,
        detail: `attempt ${attemptNum}/${totalAttempts} aborted (run suspended or stopped) ${turnsClause} from model "${modelName}" (provider "${provider}")`,
      };
    }
    if (timedOut) {
      return {
        ok: false, provider, reason: 'timeout', transport: 'pi', tokens: addTokens(cumulative, liveInFlightUsage), partial: true,
        detail: `attempt ${attemptNum}/${totalAttempts} timed out after ${timeoutMs}ms, ${turnsClause} from model "${modelName}" (provider "${provider}")`,
      };
    }
    return {
      ok: false, provider, reason: 'terminal', transport: 'pi', retryable: false,
      detail: `pi child exited before reporting a result (code ${exitCode.code ?? 'null'}, signal ${exitCode.signal ?? 'null'})` + (handle.stderr.tail.trim() ? `\n--- child stderr (tail) ---\n${handle.stderr.tail.trim()}` : ''),
      tokens: addTokens(cumulative, liveInFlightUsage),
    };
  }

  async stop(): Promise<void> {
    this._stopped = true;
    for (const session of [...this._sessions.values()]) this._closeSession(session, 'closed', 'the engine stopped');
    for (const handle of this._warm.splice(0)) {
      if (handle.child.pid !== undefined) {
        try { this._cliLifecycle.killGroup({ pid: handle.child.pid }); } catch { /* already gone */ }
      }
      removePiAgentDir(handle.agentDir);
    }
    // Beyond the warm pool above, nothing is owned at the gateway level — each dispatch's child is
    // reaped per-call (group-killed on exit/timeout/abort), never held past its own invoke() call.
  }
}

/** Per-model-turn latency split from the child's own timestamps (one clock, so no skew):
 *  ttftMs = request start → first streamed delta (thinking included); ttfoMs = → first visible
 *  text/tool-call delta; openMs = → provider stream opened; streamMs = first delta → message end;
 *  totalMs = request start → message end. A missing stage stays absent, never a made-up zero. */
export function piTurnTimingSummary(t: PiTurnTiming | undefined): { totalMs: number; openMs?: number; ttftMs?: number; ttfoMs?: number; streamMs?: number } | undefined {
  if (!t || typeof t.turnAt !== 'number' || typeof t.endAt !== 'number') return undefined;
  const d = (x: number | undefined): number | undefined => (typeof x === 'number' ? Math.max(0, x - t.turnAt) : undefined);
  const out: { totalMs: number; openMs?: number; ttftMs?: number; ttfoMs?: number; streamMs?: number } = { totalMs: Math.max(0, t.endAt - t.turnAt) };
  const open = d(t.openAt); if (open !== undefined) out.openMs = open;
  const ttft = d(t.firstAt); if (ttft !== undefined) { out.ttftMs = ttft; out.streamMs = Math.max(0, t.endAt - (t.firstAt as number)); }
  const ttfo = d(t.firstOutAt); if (ttfo !== undefined) out.ttfoMs = ttfo;
  return out;
}
