// v40 (DES-267, ARCH-183, ADR-087/088/089/093, TASK-263): the ONE file that imports pi-ai's
// `/api/*` entrypoints directly (enforced by tests/unit/direct-models-import-boundary.test.ts). This
// module owns the engine-side fetch seam, outcome classification, backoff, and retry loop for
// decide()/generateImage()/generateAudio() — pi-ai's own request is always made with `maxRetries: 0` and no
// `timeoutMs`/`maxRetryDelayMs`/`headers`, so this loop is the ONLY retry/timeout authority; pi-ai
// itself never throws (`classify`/`generateImages` both catch everything into `stopReason`), so the
// loop reads `res.stopReason`, never a try/catch around the provider call.
// #169: generateAudio() has no pi-ai codec (pi-ai has no audio API), so `runAudio` below makes the
// OpenRouter streaming chat-completions request and parses its SSE body itself — through the SAME
// observed fetch seam and retry loop, and it never throws out of an attempt either (every failure
// becomes a `piStop`, exactly the pi-ai contract the loop relies on).
import type { PrimitiveName } from '../primitives/registry.js';
import { classify } from '@earendil-works/pi-ai/api/typesafe-system-one';
import { generateImages } from '@earendil-works/pi-ai/api/openrouter-images';
import type {
  ClassifierModel,
  ImageModel,
  ClassifierContext,
  ImagesContext,
  ImagesInputContent,
  Usage,
} from '@earendil-works/pi-ai';
import { codedError } from '../errors.js';
import type { ErrorCode } from '../errors.js';
import type { AttemptReason } from '../event-log.js';
import type { DecideAnswer, DecideQuestion, Tokens } from '../types.js';
import { checkAnswers } from './inputs.js';
import type { SecretSource } from '../secret-resolver.js';
import { resolveOpenrouterKey } from '../gateway/openrouter-key.js';

type JsonObject = Record<string, unknown>;

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'; // constant, never config/catalog/script
export const BACKOFF_BASE_MS = 250;
export const RETRY_AFTER_CAP_MS = 10_000;
export const MAX_DECIDE_RESPONSE_BYTES = 1_048_576;
export const MAX_IMAGE_RESPONSE_BYTES = 33_554_432;
/** #169: a 30 s Lyria clip is ~1 MB of base64 in one SSE chunk; the image cap leaves ample room. */
export const MAX_AUDIO_RESPONSE_BYTES = 33_554_432;
/** embed(): 128 inputs × a few thousand floats each fits well under this. */
export const MAX_EMBED_RESPONSE_BYTES = 33_554_432;
/** rerank(): scores for at most 256 documents (the provider may echo the documents back). */
export const MAX_RERANK_RESPONSE_BYTES = 8_388_608;
/** transcribe(): the transcript JSON (verbose segments are never asked for). */
export const MAX_TRANSCRIBE_RESPONSE_BYTES = 4_194_304;
/** generateVideo(): the downloaded clip (one request of the attempt; status bodies are tiny). */
export const MAX_VIDEO_RESPONSE_BYTES = 67_108_864;
/** generateVideo(): how long to wait between status polls (the provider's own advice is 10-30 s). */
export const VIDEO_POLL_INTERVAL_MS = 10_000;
export const IMAGE_USAGE_INCLUDE = true; // Gate 7.5 may flip; not a key

export interface AttemptObservation {
  attempt: number;
  outcome: 'ok' | 'retry' | 'failed';
  reason?: AttemptReason;
  status?: number;
  providerMs: number;
  backoffMs?: number;
  // v41b (ARCH-183, Gate 8 r1 V41-A1): this attempt's OWN spend — never guessed from the final
  // attempt — so the handler can price every `retry`/`failed` row it emits, not only the call's
  // eventual settle. `null`/absent exactly when the seam observed no readable cost for THIS attempt
  // (a non-2xx body, a timeout, a network failure before any body read completed).
  wireCostUSD: number | null;
  tokens?: Tokens;
}

export interface DirectDeps {
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  // v41 (DES-267 delta, REQ-227, TASK-276): `clear()` is REQUIRED (not optional) so tsc catches
  // every fake missing it — the attempt timer must be cleared in the same `finally` that ends the
  // attempt, before classification and before any backoff sleep (never leaked past the call).
  attemptSignal: (ms: number) => { signal: AbortSignal; fired(): boolean; clear(): void };
  random: () => number;
  resolveKey: () => string | undefined;
  onAttempt: (o: AttemptObservation) => void;
}

function abortError(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

/** Production `DirectDeps` — a real `setTimeout`-based `sleep`/`attemptSignal`, the real `fetch`,
 *  and the lifted `resolveOpenrouterKey`. `onAttempt` is a no-op here; a caller that wants the
 *  per-attempt observation (DES-274's handler, for its `retry`/`failed` events) overrides it. */
export function defaultDirectDeps(secretSource: SecretSource): DirectDeps {
  return {
    fetch: globalThis.fetch,
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(abortError());
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    attemptSignal: (ms) => {
      const ctrl = new AbortController();
      let fired = false;
      ctrl.signal.addEventListener('abort', () => {
        fired = true;
      });
      const timer = setTimeout(() => ctrl.abort(), ms);
      return { signal: ctrl.signal, fired: () => fired, clear: () => clearTimeout(timer) };
    },
    random: () => Math.random(), // det:allow — production default of the injectable `random` seam (backoff jitter only, never a resume-replay key input); tests inject a fixed value
    resolveKey: () => resolveOpenrouterKey(secretSource),
    onAttempt: () => {},
  };
}

export interface SeamRecord {
  invoked: boolean;
  status?: number;
  retryAfterMs: number | null;
  providerMs: number;
  truncated: boolean;
  wireCostUSD: number | null;
}

// v40 Gate 6.5 (verifier, determinism_check): `nowMs` is `deps.now()` at the caller — never a
// direct wall-clock read — so a `retry-after` HTTP-date header resolves against the SAME clock
// the rest of this module's timing already uses, and a time-travel re-run shifts both sides
// together instead of comparing a shifted header-parsed date against an unshifted real clock.
function parseRetryAfterMs(headers: Headers, nowMs: number): number | null {
  const ms = headers.get('retry-after-ms');
  if (ms !== null) {
    const v = Number(ms);
    if (Number.isFinite(v)) return v;
  }
  const sec = headers.get('retry-after');
  if (sec !== null) {
    const asSeconds = Number(sec);
    if (Number.isFinite(asSeconds)) return asSeconds * 1000;
    const asDate = Date.parse(sec);
    if (!Number.isNaN(asDate)) return Math.max(0, asDate - nowMs);
  }
  return null;
}

/** v41 (DES-267 delta, REQ-227, TASK-276): races `p` against `signal` — already-aborted rejects
 *  synchronously without awaiting `p` at all (so a hung `p` is never even subscribed to); otherwise
 *  rejects the moment `signal` fires, removing its own listener either way. `onAbort` (if given) is
 *  called once, exactly on the abort path — the caller's hook to cancel the underlying stream/reader
 *  without awaiting that cancellation. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal, onAbort?: () => void): Promise<T> {
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbortEvent = (): void => {
      onAbort?.();
      reject(abortError());
    };
    signal.addEventListener('abort', onAbortEvent, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbortEvent);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbortEvent);
        reject(e);
      },
    );
  });
}

/** Reads a `Response` body through a reader that stops the moment it would exceed `maxBytes`,
 *  cancelling the stream rather than buffering the rest — the caller treats a truncated read as a
 *  hard failure (never a partial body it tries to parse).
 *  v41 (DES-267 delta, REQ-227, TASK-276): every read — including the no-body `arrayBuffer()` — is
 *  raced against `signal` via `untilAborted`, so a body that never enqueues/closes (the #168 hang)
 *  still ends within the attempt's deadline instead of hanging forever; the stream's own `cancel()`
 *  is fired (never awaited) the moment the signal aborts. */
async function readCapped(res: Response, maxBytes: number, signal: AbortSignal): Promise<{ buf: Uint8Array; truncated: boolean }> {
  if (!res.body) {
    const buf = new Uint8Array(await untilAborted(res.arrayBuffer(), signal));
    return { buf, truncated: buf.byteLength > maxBytes };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await untilAborted(reader.read(), signal, () => {
      void reader.cancel().catch(() => {});
    });
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total <= maxBytes ? total : 0);
  if (!truncated) {
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
  }
  return { buf, truncated };
}

function usageCostOf(parsed: unknown): number | null {
  const cost = (parsed as { usage?: { cost?: unknown } } | null)?.usage?.cost;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/** #169: the JSON payload of every `data:` line of a Server-Sent-Events body, in order — comment
 *  lines (`: ...`), blank lines, other fields and the `[DONE]` terminator skipped, CRLF tolerated.
 *  `null` when any `data:` payload is not valid JSON (a truncated/garbled stream is never half-read). */
function sseDataPayloads(text: string): unknown[] | null {
  const out: unknown[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '' || payload === '[DONE]') continue;
    try {
      out.push(JSON.parse(payload));
    } catch {
      return null;
    }
  }
  return out;
}

/** A 2xx body's `usage.cost` — a JSON body's own, or (#169: generateAudio()'s streaming response)
 *  the LAST SSE chunk that carries one. Anything else -> `null`, never guessed. */
function readWireCostUSD(status: number, buf: Uint8Array): number | null {
  if (status < 200 || status >= 300) return null;
  const text = Buffer.from(buf).toString('utf8');
  try {
    return usageCostOf(JSON.parse(text));
  } catch {
    // not a JSON body — try it as an SSE stream below.
  }
  const payloads = sseDataPayloads(text);
  if (payloads === null) return null;
  let cost: number | null = null;
  for (const p of payloads) {
    const c = usageCostOf(p);
    if (c !== null) cost = c;
  }
  return cost;
}

/** Wraps `deps.fetch` so every call it makes is OBSERVED: `invoked` is set before the underlying
 *  fetch settles (so a rejecting fetch — network error or abort — still reports `invoked:true`,
 *  `status:undefined`), the body is read through `readCapped`, and `wireCostUSD` is read from a 2xx
 *  JSON body's `usage.cost` only. One `SeamRecord` per call; `last()` answers the MOST RECENT one
 *  (`null` before any call this instance has made).
 *  v41 (DES-267 delta, REQ-227, TASK-276): `signal` is the attempt's own abort signal — the ONLY
 *  thing this seam races against (never `init.signal`; pi-ai's own forwarding is not relied on).
 *  Already-aborted on entry → record `invoked:true,status:undefined` and throw WITHOUT calling
 *  `deps.fetch` at all; otherwise the fetch call itself and every body read are raced against it via
 *  `untilAborted`/`readCapped`, so a hung body (not just hung headers) still ends on time. */
export function makeObservedFetch(
  deps: Pick<DirectDeps, 'fetch' | 'now'>,
  maxBodyBytes: number,
  signal: AbortSignal,
): { fetch: typeof fetch; last(): SeamRecord | null } {
  let record: SeamRecord | null = null;
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const start = deps.now();
    if (signal.aborted) {
      record = { invoked: true, status: undefined, retryAfterMs: null, providerMs: deps.now() - start, truncated: false, wireCostUSD: null };
      throw abortError();
    }
    try {
      const res = await untilAborted(deps.fetch(input, init), signal);
      const { buf, truncated } = await readCapped(res, maxBodyBytes, signal);
      const providerMs = deps.now() - start;
      if (truncated) {
        record = { invoked: true, status: res.status, retryAfterMs: parseRetryAfterMs(res.headers, deps.now()), providerMs, truncated: true, wireCostUSD: null };
        throw new Error('direct-models: response body exceeded the byte cap');
      }
      record = {
        invoked: true,
        status: res.status,
        retryAfterMs: parseRetryAfterMs(res.headers, deps.now()),
        providerMs,
        truncated: false,
        wireCostUSD: readWireCostUSD(res.status, buf),
      };
      return new Response(buf as ConstructorParameters<typeof Response>[0], { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (err) {
      if (record === null) {
        record = { invoked: true, status: undefined, retryAfterMs: null, providerMs: deps.now() - start, truncated: false, wireCostUSD: null };
      }
      throw err;
    }
  }) as typeof fetch;
  return { fetch: fetchImpl, last: () => record };
}

export function classifyAttempt(i: {
  runAborted: boolean;
  timeoutFired: boolean;
  seam: { invoked: boolean; truncated: boolean; status?: number } | null;
  piStop: 'stop' | 'error' | 'aborted';
  hasOutput: boolean;
}): { outcome: 'ok' } | { outcome: 'fail'; reason: AttemptReason; retryable: boolean; status?: number } {
  if (i.runAborted) return { outcome: 'fail', reason: 'aborted', retryable: false };
  if (i.timeoutFired) return { outcome: 'fail', reason: 'timeout', retryable: true };
  if (i.seam?.truncated) return { outcome: 'fail', reason: 'response_too_large', retryable: false };
  const status = i.seam?.status;
  if (status !== undefined) {
    if (status === 429 || status >= 500) return { outcome: 'fail', reason: 'http', retryable: true, status };
    if (status >= 400) return { outcome: 'fail', reason: 'http', retryable: false, status };
  }
  if (i.piStop === 'error') {
    // v41 (DES-267 delta, REQ-227, TASK-276): `network` is now retryable — a rejection with no
    // status (UND_ERR_SOCKET, ETIMEDOUT, a reset) looks exactly like the transient wire failures
    // #168 reproduced; V40-Q9's "only 429/5xx/timeout" carve-out is withdrawn.
    if (i.seam?.invoked && status === undefined) return { outcome: 'fail', reason: 'network', retryable: true };
    return { outcome: 'fail', reason: 'malformed', retryable: false };
  }
  if (i.piStop === 'stop' && !i.hasOutput) return { outcome: 'fail', reason: 'no_output', retryable: false };
  return { outcome: 'ok' };
}

export function backoffMs(attempt: number, retryAfterMs: number | null, rand: number): number | 'over_cap' {
  if (retryAfterMs !== null) {
    if (retryAfterMs > RETRY_AFTER_CAP_MS) return 'over_cap';
    return retryAfterMs;
  }
  return Math.min(RETRY_AFTER_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1) * (0.75 + 0.25 * rand));
}

export function toPiAiModel(row: {
  id: string;
  modelType: 'decision' | 'image-gen';
  modalitiesIn?: string[];
  contextWindow?: number;
}): PiClassifierModel | PiImageModel {
  const input: ('text' | 'image')[] = row.modalitiesIn?.includes('image') ? ['text', 'image'] : ['text'];
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  if (row.modelType === 'decision') {
    const m: PiClassifierModel = {
      id: row.id,
      name: row.id,
      api: 'typesafe-system-one',
      type: 'classifier',
      provider: 'openrouter',
      baseUrl: OPENROUTER_BASE_URL,
      input,
      cost,
      contextWindow: row.contextWindow ?? 32768,
    };
    return m;
  }
  const m: PiImageModel = {
    id: row.id,
    name: row.id,
    api: 'openrouter-images',
    type: 'image',
    provider: 'openrouter',
    baseUrl: OPENROUTER_BASE_URL,
    input,
    cost,
    output: ['image'],
  };
  return m;
}

export type PiClassifierModel = ClassifierModel<'typesafe-system-one'>;
export type PiImageModel = ImageModel<'openrouter-images'>;

function reasonWord(reason: AttemptReason, status?: number): string {
  return reason === 'http' ? `HTTP ${status}` : reason;
}

/** `label` is NOT on DES-267's `runDecide`/`runImage` signature (the caller — DES-274's handler —
 *  owns the author-chosen label); kept optional here so the grammar still degrades to
 *  `"decide failed: ..."` rather than guessing an identifier this module was never given.
 *  v41b (ARCH-183/187, Gate 8 r1 V41-A1): `spends` is every attempt dispatched so far, in order —
 *  not just the one that just failed — so the engine-side catch arm can price and charge each one
 *  (an earlier 2xx-then-reset or 429 attempt may have cost the provider something this module
 *  cannot itself read back) rather than silently dropping it. */
export function primitiveFailedError(
  kind: PrimitiveName,
  label: string | undefined,
  reason: AttemptReason,
  attempts: number,
  status: number | undefined,
  retryable: boolean,
  spends: FailedSpend[],
): Error & { code: ErrorCode; detail?: Record<string, unknown> } {
  const who = label !== undefined ? ` '${label}'` : '';
  const plural = attempts === 1 ? 'attempt' : 'attempts';
  const message = `${kind}${who} failed: ${reasonWord(reason, status)} after ${attempts} ${plural}`;
  return codedError('PRIMITIVE_FAILED', message, { reason, status, attempts, retryable, spends });
}

/** What ONE dispatched attempt was billed, as far as the wire/codec said for THAT attempt
 *  (ARCH-187, Gate 8 r1 V40-C2/V41-A1): carried, one per attempt, on `PRIMITIVE_FAILED.detail.spends`
 *  and on the success result's own `spends` — for the engine-side catch/settle arm to price and
 *  charge — never part of the message body. */
export interface FailedSpend { wireCostUSD: number | null; tokens?: Tokens }

/** One attempt's outcome, shared by `runDecide`/`runImage`'s retry loop: `malformed` is the
 *  decide-only post-check (`checkAnswers`) folded in as if `classifyAttempt` itself had said so. */
interface AttemptResult<T> {
  piStop: 'stop' | 'error' | 'aborted';
  hasOutput: boolean;
  malformed: boolean;
  value: T;
  /** the codec's own usage for this attempt (if any) — charged on failure too (V40-C2). */
  tokens?: Tokens;
  /** Set by an attempt that makes several requests (generateVideo: submit, polls, download): the
   *  cost one of them reported, instead of the last request's own `usage.cost`. */
  wireCostUSD?: number | null;
}

async function runWithRetry<T>(
  kind: PrimitiveName,
  label: string | undefined,
  timeoutMs: number,
  retries: number,
  runSignal: AbortSignal,
  deps: DirectDeps,
  maxBodyBytes: number,
  attempt: (fetchImpl: typeof fetch, signal: AbortSignal) => Promise<AttemptResult<T>>,
): Promise<{ value: T; seam: SeamRecord | null; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  let providerMsTotal = 0;
  let backoffMsTotal = 0;
  // v41b (ARCH-183, Gate 8 r1 V41-A1): every dispatched attempt's spend, in order — widening the
  // retry set to `network` and putting the body read under the deadline means an EARLIER attempt
  // can be billed (200 headers then a mid-body reset/timeout) and then retried past; dropping that
  // attempt's spend would leave real, observable-to-the-provider cost priced as a known $0.
  const spends: FailedSpend[] = [];
  for (let a = 1; ; a++) {
    // v41 (DES-267 delta, REQ-227, TASK-276): the signal is built BEFORE the seam (so the seam's
    // fetch and every body read are covered from the start), and the attempt timer is cleared in
    // the same `finally` that ends the attempt — before classification and before any backoff
    // sleep — so nothing leaks past the call.
    const { signal: tSig, fired, clear } = deps.attemptSignal(timeoutMs);
    const signal = AbortSignal.any([tSig, runSignal]);
    const observed = makeObservedFetch({ fetch: deps.fetch, now: deps.now }, maxBodyBytes, signal);
    let attemptResult: AttemptResult<T>;
    try {
      attemptResult = await attempt(observed.fetch, signal);
    } finally {
      clear();
    }
    const { piStop, hasOutput, malformed, value, tokens } = attemptResult;
    const seam = observed.last();
    const wireCostUSD = attemptResult.wireCostUSD !== undefined ? attemptResult.wireCostUSD : (seam?.wireCostUSD ?? null);
    const spend: FailedSpend = { wireCostUSD, ...(tokens !== undefined ? { tokens } : {}) };
    spends.push(spend);
    providerMsTotal += seam?.providerMs ?? 0;
    let classification = classifyAttempt({
      runAborted: runSignal.aborted,
      timeoutFired: fired(),
      seam: seam ? { invoked: seam.invoked, truncated: seam.truncated, status: seam.status } : null,
      piStop,
      hasOutput,
    });
    if (classification.outcome === 'ok' && malformed) {
      classification = { outcome: 'fail', reason: 'malformed', retryable: false };
    }
    if (classification.outcome === 'ok') {
      return { value, seam, attempts: a, providerMsTotal, backoffMsTotal, spends };
    }
    if (classification.reason === 'aborted') {
      throw primitiveFailedError(kind, label, classification.reason, a, classification.status, false, spends);
    }
    if (!classification.retryable || a > retries) {
      deps.onAttempt({ attempt: a, outcome: 'failed', reason: classification.reason, status: classification.status, providerMs: seam?.providerMs ?? 0, wireCostUSD: spend.wireCostUSD, ...(spend.tokens !== undefined ? { tokens: spend.tokens } : {}) });
      throw primitiveFailedError(kind, label, classification.reason, a, classification.status, classification.retryable, spends);
    }
    const b = backoffMs(a, seam?.retryAfterMs ?? null, deps.random());
    if (b === 'over_cap') {
      deps.onAttempt({ attempt: a, outcome: 'failed', reason: classification.reason, status: classification.status, providerMs: seam?.providerMs ?? 0, wireCostUSD: spend.wireCostUSD, ...(spend.tokens !== undefined ? { tokens: spend.tokens } : {}) });
      throw primitiveFailedError(kind, label, classification.reason, a, classification.status, true, spends);
    }
    backoffMsTotal += b;
    deps.onAttempt({ attempt: a, outcome: 'retry', reason: classification.reason, status: classification.status, providerMs: seam?.providerMs ?? 0, backoffMs: b, wireCostUSD: spend.wireCostUSD, ...(spend.tokens !== undefined ? { tokens: spend.tokens } : {}) });
    await deps.sleep(b, runSignal);
  }
}

function pickTokens(usage: Usage | undefined): Tokens | undefined {
  if (!usage) return undefined;
  return { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite };
}

export async function runDecide(
  req: {
    model: PiClassifierModel;
    state: JsonObject;
    questions: Record<string, DecideQuestion>;
    timeoutMs: number;
    retries: number;
    runSignal: AbortSignal;
    label?: string;
  },
  deps: DirectDeps,
): Promise<{ answers: Record<string, DecideAnswer>; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const context: ClassifierContext = { state: req.state as ClassifierContext['state'], questions: req.questions };
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry(
    'decide',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_DECIDE_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      const res = await classify(req.model, context, { fetch: fetchImpl, apiKey: deps.resolveKey(), signal, maxRetries: 0 });
      const hasOutput = Object.keys(res.answers).length > 0;
      const malformed = res.stopReason === 'stop' && !checkAnswers(req.questions, res.answers);
      return { piStop: res.stopReason, hasOutput, malformed, value: res, tokens: pickTokens(res.usage) };
    },
  );
  return {
    answers: value.answers,
    attempts,
    providerMsTotal,
    backoffMsTotal,
    spends,
  };
}

export async function runImage(
  req: {
    model: PiImageModel;
    prompt: string;
    inputImages: { data: Buffer; mimeType: string }[];
    timeoutMs: number;
    retries: number;
    runSignal: AbortSignal;
    label?: string;
  },
  deps: DirectDeps,
): Promise<{ images: { data: Buffer; mimeType: string }[]; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const input: ImagesInputContent[] = [
    { type: 'text', text: req.prompt },
    ...req.inputImages.map((img) => ({ type: 'image' as const, data: img.data.toString('base64'), mimeType: img.mimeType })),
  ];
  const context: ImagesContext = { input };
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry(
    'generateImage',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_IMAGE_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      const res = await generateImages(req.model, context, {
        fetch: fetchImpl,
        apiKey: deps.resolveKey(),
        signal,
        maxRetries: 0,
        onPayload: (p) => (IMAGE_USAGE_INCLUDE ? { ...(p as JsonObject), usage: { include: true } } : undefined),
      });
      const images = res.output.filter((o) => o.type === 'image');
      return { piStop: res.stopReason, hasOutput: images.length > 0, malformed: false, value: res, tokens: pickTokens(res.usage) };
    },
  );
  const images = value.output
    .filter((o) => o.type === 'image')
    .map((o) => ({ data: Buffer.from((o as { data: string }).data, 'base64'), mimeType: (o as { mimeType: string }).mimeType }));
  return {
    images,
    attempts,
    providerMsTotal,
    backoffMsTotal,
    spends,
  };
}

/** #169: one parsed generateAudio() stream — every `choices[0].delta.audio.data` piece decoded and
 *  concatenated in order, every `delta.content` string concatenated as `text`, and the LAST chunk's
 *  `usage` object. `ok:false` for a stream that cannot be trusted: an unparseable `data:` line, or a
 *  chunk carrying a top-level `error` (OpenRouter reports a mid-stream upstream failure that way,
 *  on an HTTP 200). */
export function parseAudioSse(text: string):
  | { ok: true; audio: Buffer; text: string; usage?: Record<string, unknown> }
  | { ok: false } {
  const payloads = sseDataPayloads(text);
  if (payloads === null) return { ok: false };
  const pieces: string[] = [];
  let out = '';
  let transcript = '';
  let usage: Record<string, unknown> | undefined;
  for (const p of payloads) {
    if (p === null || typeof p !== 'object' || Array.isArray(p)) return { ok: false };
    const obj = p as { error?: unknown; usage?: unknown; choices?: unknown };
    if (obj.error !== undefined) return { ok: false };
    if (obj.usage !== null && typeof obj.usage === 'object' && !Array.isArray(obj.usage)) usage = obj.usage as Record<string, unknown>;
    const choice = Array.isArray(obj.choices) ? (obj.choices[0] as { delta?: { content?: unknown; audio?: { data?: unknown; transcript?: unknown } } } | undefined) : undefined;
    const delta = choice?.delta;
    if (typeof delta?.content === 'string') out += delta.content;
    if (typeof delta?.audio?.transcript === 'string') transcript += delta.audio.transcript;
    if (typeof delta?.audio?.data === 'string' && delta.audio.data.length > 0) pieces.push(delta.audio.data);
  }
  // an audio-chat model speaks its answer: its words arrive as the audio's transcript, not content
  if (out === '') out = transcript;
  // Pieces that are each whole base64 quanta (length % 4 === 0, padding included) decode
  // independently; otherwise the stream split one encoding mid-quantum, so join first.
  const audio = pieces.every((x) => x.length % 4 === 0)
    ? Buffer.concat(pieces.map((x) => Buffer.from(x, 'base64')))
    : Buffer.from(pieces.join(''), 'base64');
  return { ok: true, audio, text: out, ...(usage !== undefined ? { usage } : {}) };
}

function finiteCount(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function usageTokens(usage: Record<string, unknown> | undefined): Tokens | undefined {
  if (usage === undefined) return undefined;
  if (usage['prompt_tokens'] === undefined && usage['completion_tokens'] === undefined) return undefined;
  return { input: finiteCount(usage['prompt_tokens']), output: finiteCount(usage['completion_tokens']), cacheRead: 0, cacheWrite: 0 };
}

/** #169: generateAudio()'s provider call — OpenRouter's chat-completions endpoint with
 *  `modalities:["audio","text"]`, which refuses a non-streaming request (HTTP 400 "Audio output
 *  requires stream: true"), so the request always streams and the whole SSE body is read through
 *  the observed seam (byte cap, attempt deadline, wire cost) before it is parsed. `model` is the
 *  OpenRouter model id (no `openrouter/` prefix). */
export async function runAudio(
  req: {
    model: string;
    prompt: string;
    /** Set: an OpenAI-style audio chat — `audio:{voice, format:'pcm16'}`, answered as raw PCM16. */
    voice?: string;
    /** An audio input file, sent with the prompt as an `input_audio` part. */
    inputAudio?: { data: Buffer; format: string };
    timeoutMs: number;
    retries: number;
    runSignal: AbortSignal;
    label?: string;
  },
  deps: DirectDeps,
): Promise<{ audio: Buffer; text: string; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const content = req.inputAudio === undefined
    ? req.prompt
    : [{ type: 'text', text: req.prompt }, { type: 'input_audio', input_audio: { data: req.inputAudio.data.toString('base64'), format: req.inputAudio.format } }];
  const body = JSON.stringify({
    model: req.model,
    modalities: ['audio', 'text'],
    ...(req.voice !== undefined ? { audio: { voice: req.voice, format: 'pcm16' } } : {}),
    messages: [{ role: 'user', content }],
    stream: true,
    usage: { include: true },
  });
  const empty = { audio: Buffer.alloc(0), text: '' };
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry(
    'generateAudio',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_AUDIO_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      try {
        const res = await fetchImpl(`${OPENROUTER_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${deps.resolveKey() ?? ''}`, 'content-type': 'application/json', accept: 'text/event-stream' },
          body,
          signal,
        });
        if (!res.ok) return { piStop: 'error', hasOutput: false, malformed: false, value: empty };
        const parsed = parseAudioSse(await res.text());
        if (!parsed.ok) return { piStop: 'error', hasOutput: false, malformed: false, value: empty };
        const tokens = usageTokens(parsed.usage);
        return {
          piStop: 'stop',
          hasOutput: parsed.audio.length > 0,
          malformed: false,
          value: { audio: parsed.audio, text: parsed.text },
          ...(tokens !== undefined ? { tokens } : {}),
        };
      } catch {
        // network failure / abort / byte cap — the seam has already recorded what it observed;
        // `classifyAttempt` reads that (status, truncated, timeout), never this error's text.
        return { piStop: 'error', hasOutput: false, malformed: false, value: empty };
      }
    },
  );
  return { audio: value.audio, text: value.text, attempts, providerMsTotal, backoffMsTotal, spends };
}

/** embed()'s response, checked: one finite-number vector per input, all the same length, in input
 *  order (`data[].index`). `null` for anything else. */
export function parseEmbeddings(body: unknown, count: number): { vectors: number[][]; tokens?: Tokens } | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { data, usage } = body as { data?: unknown; usage?: unknown };
  if (!Array.isArray(data) || data.length !== count) return null;
  const vectors: (number[] | undefined)[] = new Array(count);
  for (const [pos, row] of data.entries()) {
    const { embedding, index } = (row ?? {}) as { embedding?: unknown; index?: unknown };
    const at = typeof index === 'number' && Number.isInteger(index) ? index : pos;
    if (at < 0 || at >= count || vectors[at] !== undefined) return null;
    if (!Array.isArray(embedding) || embedding.length === 0 || !embedding.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
    vectors[at] = embedding as number[];
  }
  const dims = vectors[0]!.length;
  if (vectors.some((v) => v === undefined || v.length !== dims)) return null;
  const u = usage !== null && typeof usage === 'object' && !Array.isArray(usage) ? (usage as Record<string, unknown>) : undefined;
  const tokens = u !== undefined && u['prompt_tokens'] !== undefined ? { input: finiteCount(u['prompt_tokens']), output: 0, cacheRead: 0, cacheWrite: 0 } : undefined;
  return { vectors: vectors as number[][], ...(tokens !== undefined ? { tokens } : {}) };
}

/** embed()'s provider call — OpenRouter `POST /embeddings` (JSON in, JSON out; the seam reads the
 *  body's `usage.cost`). A 2xx body that does not hold one valid vector per input is `malformed`
 *  (not retried). `model` is the OpenRouter model id (no `openrouter/` prefix). */
export async function runEmbed(
  req: { model: string; input: string[]; timeoutMs: number; retries: number; runSignal: AbortSignal; label?: string },
  deps: DirectDeps,
): Promise<{ vectors: number[][]; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const body = JSON.stringify({ model: req.model, input: req.input, encoding_format: 'float' });
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry(
    'embed',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_EMBED_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      try {
        const res = await fetchImpl(`${OPENROUTER_BASE_URL}/embeddings`, {
          method: 'POST',
          headers: { authorization: `Bearer ${deps.resolveKey() ?? ''}`, 'content-type': 'application/json' },
          body,
          signal,
        });
        if (!res.ok) return { piStop: 'error', hasOutput: false, malformed: false, value: [] as number[][] };
        const parsed = parseEmbeddings(await res.json(), req.input.length);
        if (parsed === null) return { piStop: 'stop', hasOutput: true, malformed: true, value: [] as number[][] };
        return { piStop: 'stop', hasOutput: true, malformed: false, value: parsed.vectors, ...(parsed.tokens !== undefined ? { tokens: parsed.tokens } : {}) };
      } catch {
        return { piStop: 'error', hasOutput: false, malformed: false, value: [] as number[][] };
      }
    },
  );
  return { vectors: value, attempts, providerMsTotal, backoffMsTotal, spends };
}

/** rerank()'s response, checked: `results[]` of `{index, relevance_score}` — each index a distinct
 *  position in the documents list, each score finite — kept in the provider's order (best first),
 *  at most `topN` (or every document). `null` for anything else. */
export function parseRerank(body: unknown, count: number, topN: number | undefined): { index: number; score: number }[] | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const results = (body as { results?: unknown }).results;
  if (!Array.isArray(results) || results.length === 0 || results.length > (topN ?? count)) return null;
  const seen = new Set<number>();
  const out: { index: number; score: number }[] = [];
  for (const r of results) {
    const { index, relevance_score } = (r ?? {}) as { index?: unknown; relevance_score?: unknown };
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) return null;
    if (typeof relevance_score !== 'number' || !Number.isFinite(relevance_score)) return null;
    seen.add(index);
    out.push({ index, score: relevance_score });
  }
  return out;
}

/** rerank()'s provider call — OpenRouter `POST /rerank` (JSON in, JSON out; the seam reads the
 *  body's `usage.cost`). A 2xx body without valid results is `malformed` (not retried). */
export async function runRerank(
  req: { model: string; query: string; documents: string[]; topN: number | undefined; timeoutMs: number; retries: number; runSignal: AbortSignal; label?: string },
  deps: DirectDeps,
): Promise<{ results: { index: number; score: number }[]; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const body = JSON.stringify({ model: req.model, query: req.query, documents: req.documents, ...(req.topN !== undefined ? { top_n: req.topN } : {}) });
  type R = { index: number; score: number }[];
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry(
    'rerank',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_RERANK_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      try {
        const res = await fetchImpl(`${OPENROUTER_BASE_URL}/rerank`, {
          method: 'POST',
          headers: { authorization: `Bearer ${deps.resolveKey() ?? ''}`, 'content-type': 'application/json' },
          body,
          signal,
        });
        if (!res.ok) return { piStop: 'error', hasOutput: false, malformed: false, value: [] as R };
        const parsed = parseRerank(await res.json(), req.documents.length, req.topN);
        if (parsed === null) return { piStop: 'stop', hasOutput: true, malformed: true, value: [] as R };
        return { piStop: 'stop', hasOutput: true, malformed: false, value: parsed };
      } catch {
        return { piStop: 'error', hasOutput: false, malformed: false, value: [] as R };
      }
    },
  );
  return { results: value, attempts, providerMsTotal, backoffMsTotal, spends };
}

/** transcribe()'s provider call — OpenRouter `POST /audio/transcriptions` with the audio inline as
 *  base64 `input_audio` (JSON in, JSON out; the seam reads the body's `usage.cost`). A 2xx body
 *  without a string `text` is `malformed` (not retried); an empty transcript (silence) is valid. */
export async function runTranscribe(
  req: { model: string; audio: Buffer; format: string; language: string | undefined; prompt: string | undefined; timeoutMs: number; retries: number; runSignal: AbortSignal; label?: string },
  deps: DirectDeps,
): Promise<{ text: string; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const body = JSON.stringify({
    model: req.model,
    input_audio: { data: req.audio.toString('base64'), format: req.format },
    ...(req.language !== undefined ? { language: req.language } : {}),
    ...(req.prompt !== undefined ? { prompt: req.prompt } : {}),
  });
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry(
    'transcribe',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_TRANSCRIBE_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      try {
        const res = await fetchImpl(`${OPENROUTER_BASE_URL}/audio/transcriptions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${deps.resolveKey() ?? ''}`, 'content-type': 'application/json' },
          body,
          signal,
        });
        if (!res.ok) return { piStop: 'error', hasOutput: false, malformed: false, value: '' };
        const parsed = (await res.json()) as { text?: unknown } | null;
        const text = parsed !== null && typeof parsed === 'object' ? parsed.text : undefined;
        if (typeof text !== 'string') return { piStop: 'stop', hasOutput: true, malformed: true, value: '' };
        return { piStop: 'stop', hasOutput: true, malformed: false, value: text };
      } catch {
        return { piStop: 'error', hasOutput: false, malformed: false, value: '' };
      }
    },
  );
  return { text: value, attempts, providerMsTotal, backoffMsTotal, spends };
}

/** generateSpeech()'s provider call — OpenRouter `POST /audio/speech`, which answers with the raw
 *  audio bytes (no JSON, so no `usage.cost`: the attempt is unpriced unless a cost becomes
 *  readable). An empty body is no output. */
export async function runSpeech(
  req: { model: string; text: string; voice: string | undefined; format: 'wav' | 'mp3'; instructions: string | undefined; timeoutMs: number; retries: number; runSignal: AbortSignal; label?: string },
  deps: DirectDeps,
): Promise<{ audio: Buffer; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const body = JSON.stringify({
    model: req.model,
    input: req.text,
    response_format: req.format,
    ...(req.voice !== undefined ? { voice: req.voice } : {}),
    ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
  });
  const empty = Buffer.alloc(0);
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry(
    'generateSpeech',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_AUDIO_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      try {
        const res = await fetchImpl(`${OPENROUTER_BASE_URL}/audio/speech`, {
          method: 'POST',
          headers: { authorization: `Bearer ${deps.resolveKey() ?? ''}`, 'content-type': 'application/json' },
          body,
          signal,
        });
        if (!res.ok) return { piStop: 'error', hasOutput: false, malformed: false, value: empty };
        const audio = Buffer.from(await res.arrayBuffer());
        return { piStop: 'stop', hasOutput: audio.length > 0, malformed: false, value: audio };
      } catch {
        return { piStop: 'error', hasOutput: false, malformed: false, value: empty };
      }
    },
  );
  return { audio: value, attempts, providerMsTotal, backoffMsTotal, spends };
}

/** generateVideo()'s provider call — OpenRouter's asynchronous video API, all of it inside ONE
 *  attempt (and its one `timeoutMs` deadline): `POST /videos` (202 + job id), `GET /videos/{id}`
 *  every VIDEO_POLL_INTERVAL_MS until a final status, then `GET /videos/{id}/content?index=0`.
 *  `completed` carries the job's `usage.cost`; `failed`/`cancelled`/`expired` end the attempt with
 *  no output (the cost those report, if any, is kept). */
export async function runVideo(
  req: {
    model: string;
    prompt: string;
    duration: number | undefined;
    resolution: string | undefined;
    aspectRatio: string | undefined;
    audio: boolean | undefined;
    firstFrame: { data: Buffer; mimeType: string } | undefined;
    timeoutMs: number;
    retries: number;
    runSignal: AbortSignal;
    label?: string;
  },
  deps: DirectDeps,
): Promise<{ video: Buffer; attempts: number; providerMsTotal: number; backoffMsTotal: number; spends: FailedSpend[] }> {
  const body = JSON.stringify({
    model: req.model,
    prompt: req.prompt,
    ...(req.duration !== undefined ? { duration: req.duration } : {}),
    ...(req.resolution !== undefined ? { resolution: req.resolution } : {}),
    ...(req.aspectRatio !== undefined ? { aspect_ratio: req.aspectRatio } : {}),
    ...(req.audio !== undefined ? { generate_audio: req.audio } : {}),
    ...(req.firstFrame !== undefined
      ? { frame_images: [{ type: 'image_url', image_url: { url: `data:${req.firstFrame.mimeType};base64,${req.firstFrame.data.toString('base64')}` }, frame_type: 'first_frame' }] }
      : {}),
  });
  const empty = Buffer.alloc(0);
  const auth = (): Record<string, string> => ({ authorization: `Bearer ${deps.resolveKey() ?? ''}` });
  const costOf = (j: unknown): number | null => {
    const c = (j as { usage?: { cost?: unknown } } | null)?.usage?.cost;
    return typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : null;
  };
  const { value, attempts, providerMsTotal, backoffMsTotal, spends } = await runWithRetry<Buffer>(
    'generateVideo',
    req.label,
    req.timeoutMs,
    req.retries,
    req.runSignal,
    deps,
    MAX_VIDEO_RESPONSE_BYTES,
    async (fetchImpl, signal) => {
      let cost: number | null = null;
      const fail = () => ({ piStop: 'error' as const, hasOutput: false, malformed: false, value: empty, wireCostUSD: cost });
      try {
        const submitted = await fetchImpl(`${OPENROUTER_BASE_URL}/videos`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body, signal });
        if (!submitted.ok) return { piStop: 'error', hasOutput: false, malformed: false, value: empty };
        const job = (await submitted.json()) as { id?: unknown } | null;
        const id = job !== null && typeof job === 'object' && typeof job.id === 'string' && /^[\w-]{1,200}$/.test(job.id) ? job.id : null;
        if (id === null) return { piStop: 'stop', hasOutput: true, malformed: true, value: empty };
        for (;;) {
          await deps.sleep(VIDEO_POLL_INTERVAL_MS, signal);
          const polled = await fetchImpl(`${OPENROUTER_BASE_URL}/videos/${id}`, { method: 'GET', headers: auth(), signal });
          if (!polled.ok) return fail();
          const status = (await polled.json()) as { status?: unknown } | null;
          cost = costOf(status) ?? cost;
          const s = status !== null && typeof status === 'object' ? status.status : undefined;
          if (s === 'completed') break;
          if (s === 'failed' || s === 'cancelled' || s === 'expired') return fail();
          if (s !== 'pending' && s !== 'in_progress') return { piStop: 'stop', hasOutput: true, malformed: true, value: empty, wireCostUSD: cost };
        }
        const content = await fetchImpl(`${OPENROUTER_BASE_URL}/videos/${id}/content?index=0`, { method: 'GET', headers: auth(), signal });
        if (!content.ok) return fail();
        const video = Buffer.from(await content.arrayBuffer());
        return { piStop: 'stop', hasOutput: video.length > 0, malformed: false, value: video, wireCostUSD: cost };
      } catch {
        return fail();
      }
    },
  );
  return { video: value, attempts, providerMsTotal, backoffMsTotal, spends };
}
