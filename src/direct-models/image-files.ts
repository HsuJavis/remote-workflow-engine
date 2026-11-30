// v40 (DES-268, ARCH-185, ADR-090, TASK-264): generateImage()'s (and, #169, generateAudio()'s) filesystem boundary — contained
// input read, sniffed mime, outDir resolution, tmp+rename write, `verifyFiles`. Real fs throughout
// (the host is a privileged deputy on an agent-written tree — containment/symlink-rejection must be
// proven against a real filesystem, not a faked one).
import type { PrimitiveName } from '../primitives/registry.js';
import { open, lstat, mkdir, rename, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import { codedError } from '../errors.js';
import type { AudioFile, AudioMime, ImageFile, ImageMime, VideoFile, VideoMime } from '../types.js';
import { isPathContained, resolveLanding } from '../path-containment.js';

export const DEFAULT_OUT_DIR = 'generated';

type PathRefusedReason = 'escape' | 'not_regular' | 'too_large' | 'unsupported_type';

function pathRefused(reason: PathRefusedReason, subject: string, kindWord: PrimitiveName | 'agent' = 'generateImage'): never {
  throw codedError('IMAGE_PATH_REFUSED', `IMAGE_PATH_REFUSED: ${kindWord}: ${subject} ${reason}`, { reason });
}

const EXT_FOR: Record<ImageMime, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/** Magic-byte sniff — the ONLY thing that decides a file's mime here (never a claimed extension or
 *  content-type). `null` = not one of the four accepted image types. */
export function sniffMime(buf: Buffer): ImageMime | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
  return null;
}

const AUDIO_EXT_FOR: Record<AudioMime, string> = { 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac' };

/** #169: magic-byte sniff for generateAudio()'s output — MP3 (an ID3v2 tag, or a bare MPEG audio
 *  frame sync 0xFFE? whose layer bits are not the reserved 00 — which also keeps AAC ADTS out),
 *  WAV (RIFF....WAVE), Ogg (OggS), FLAC (fLaC). `null` = none of these. */
export function sniffAudioMime(buf: Buffer): AudioMime | null {
  if (buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3') return 'audio/mpeg';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0 && (buf[1]! & 0x06) !== 0) return 'audio/mpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac';
  return null;
}

/** Rejects a lexical escape (absolute / any `..` segment) BEFORE touching the filesystem — same
 *  raw-string-first discipline as `inputs.ts`'s `outDir` check. */
function assertLexicallyContained(rel: string, subject: string, kindWord: PrimitiveName | 'agent' = 'generateImage'): void {
  if (isAbsolute(rel)) pathRefused('escape', subject, kindWord);
  for (const segment of rel.split('/')) {
    if (segment === '..') pathRefused('escape', subject, kindWord);
  }
}

/** Reads one `inputImages` entry: lexical reject -> realpath containment -> lstat regular ->
 *  `open(O_RDONLY|O_NOFOLLOW)` -> size cap -> sniff. A planted symlink (lexically inside root,
 *  really outside) is caught by the containment check before any open — a symlink that stays
 *  inside root is caught by the `lstat` regular check (never followed either way). */
export async function readContainedInput(root: string, rel: string, maxBytes: number): Promise<{ data: Buffer; mimeType: ImageMime; sha256: string }> {
  return readContainedFile(root, rel, maxBytes, sniffMime, `inputImages ${rel}`, 'generateImage');
}

/** One workspace input file, read safely: lexically and really contained, a regular file opened
 *  without following a symlink, at most `maxBytes`, and of a type `sniff` recognizes by its bytes.
 *  Every refusal is IMAGE_PATH_REFUSED naming `subject` (never the absolute path). */
export async function readContainedFile<M extends string>(
  root: string,
  rel: string,
  maxBytes: number,
  sniff: (data: Buffer) => M | null,
  subject: string,
  kindWord: PrimitiveName | 'agent',
): Promise<{ data: Buffer; mimeType: M; sha256: string }> {
  assertLexicallyContained(rel, subject, kindWord);
  const candidate = join(root, rel);
  if (!isPathContained(candidate, root)) pathRefused('escape', subject, kindWord);
  const st = await lstat(candidate).catch(() => null);
  if (!st || !st.isFile()) pathRefused('not_regular', subject, kindWord);
  const fh = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await fh.stat();
    if (stat.size > maxBytes) pathRefused('too_large', subject, kindWord);
    const data = Buffer.alloc(stat.size);
    await fh.read(data, 0, stat.size, 0);
    const mimeType = sniff(data);
    if (!mimeType) pathRefused('unsupported_type', subject, kindWord);
    return { data, mimeType, sha256: createHash('sha256').update(data).digest('hex') };
  } finally {
    await fh.close();
  }
}

/** The audio formats transcribe() accepts, by magic bytes, as OpenRouter's `input_audio.format`. */
export type InputAudioFormat = 'mp3' | 'wav' | 'ogg' | 'flac' | 'm4a' | 'webm';
export function sniffInputAudio(buf: Buffer): InputAudioFormat | null {
  const out = sniffAudioMime(buf);
  if (out !== null) return ({ 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac' } as const)[out];
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return 'm4a';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  return null;
}

/** Resolves (and creates) the absolute output directory under `root` (ARCH-185, INV-V40-7): FIRST
 *  where `mkdir -p` would really land (`resolveLanding` follows every existing symlinked component,
 *  intermediate ones included) must be contained — refused before anything is created; THEN
 *  `mkdir -p`; THEN the realpath + containment re-check as defence in depth. */
export async function resolveOutDir(root: string, outDir: string | undefined, kindWord: PrimitiveName | 'agent' = 'generateImage'): Promise<string> {
  const rel = outDir ?? DEFAULT_OUT_DIR;
  const abs = join(root, rel);
  if (!isPathContained(resolveLanding(abs), root)) pathRefused('escape', 'outDir', kindWord);
  await mkdir(abs, { recursive: true });
  if (!isPathContained(abs, root)) pathRefused('escape', 'outDir', kindWord);
  return abs;
}

function toWorkspaceRelative(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/');
}

/** Writes each image under `absDir`, atomically (`O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW` tmp file,
 *  then `rename` over the final name — a planted symlink AT the final name is replaced, never
 *  followed, since `rename`'s destination is unlinked, not opened). An image whose bytes sniff to
 *  no known mime is dropped (counted, not thrown) — `i` only advances for files actually written. */
export async function writeImages(root: string, absDir: string, label: string, callSeq: number, images: { data: Buffer }[]): Promise<{ files: ImageFile[]; dropped: number }> {
  const files: ImageFile[] = [];
  let dropped = 0;
  let i = 0;
  for (const img of images) {
    const mimeType = sniffMime(img.data);
    if (!mimeType) { dropped++; continue; }
    const name = `${label}-${callSeq}-${i}.${EXT_FOR[mimeType]}`;
    const finalPath = await writeAtomic(absDir, name, img.data);
    files.push({
      path: toWorkspaceRelative(root, finalPath),
      mimeType,
      bytes: img.data.length,
      sha256: createHash('sha256').update(img.data).digest('hex'),
    });
    i++;
  }
  return { files, dropped };
}

/** #169: generateAudio()'s write — the ONE output file as `${label}-${callSeq}-0.<ext>`, same
 *  atomic tmp+rename as `writeImages`; bytes that sniff to no known audio type -> `null`, nothing
 *  written (the caller turns that into a `no_output` failure). */
/** A generated video's type by its bytes: MP4-family (`ftyp`, QuickTime for the `qt  ` brand) or
 *  WebM/Matroska. */
export function sniffVideoMime(buf: Buffer): VideoMime | null {
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return buf.toString('ascii', 8, 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
}

/** Writes one generated video under `absDir` (atomically, like `writeAudio`); `null` when the bytes
 *  are not a known video type. */
export async function writeVideo(root: string, absDir: string, label: string, callSeq: number, data: Buffer): Promise<VideoFile | null> {
  const mimeType = sniffVideoMime(data);
  if (!mimeType) return null;
  const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }[mimeType];
  const finalPath = await writeAtomic(absDir, `${label}-${callSeq}-0.${ext}`, data);
  return { path: toWorkspaceRelative(root, finalPath), mimeType, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}

/** Raw 16-bit little-endian mono PCM (what an OpenAI-style audio chat streams as `pcm16`) wrapped in
 *  a WAV header, so the written file is playable and sniffs as audio/wav. */
export function pcm16ToWav(pcm: Buffer, sampleRate = 24_000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function writeAudio(root: string, absDir: string, label: string, callSeq: number, data: Buffer): Promise<AudioFile | null> {
  const mimeType = sniffAudioMime(data);
  if (!mimeType) return null;
  const name = `${label}-${callSeq}-0.${AUDIO_EXT_FOR[mimeType]}`;
  const finalPath = await writeAtomic(absDir, name, data);
  return {
    path: toWorkspaceRelative(root, finalPath),
    mimeType,
    bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
}

/** `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW` tmp file, then `rename` over the final name (a planted
 *  symlink AT the final name is replaced, never followed). Returns the final absolute path. */
async function writeAtomic(absDir: string, name: string, data: Buffer): Promise<string> {
  const finalPath = join(absDir, name);
  const tmpPath = join(absDir, `.${name}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`); // det:allow — tmp-filename collision avoidance only, renamed away before return; never a decision input or part of the final (deterministic) file name
  const fh = await open(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    await fh.write(data, 0, data.length, 0);
  } finally {
    await fh.close();
  }
  await rename(tmpPath, finalPath);
  return finalPath;
}

/** True iff every listed file is present, contained, a regular (non-symlink) file, and its size +
 *  sha256 match the journaled values. Any single mismatch (missing, symlinked, size, hash) -> false
 *  — never throws. */
export async function verifyFiles(root: string, files: ReadonlyArray<ImageFile | AudioFile | VideoFile>): Promise<boolean> {
  for (const f of files) {
    const abs = join(root, f.path);
    if (!isPathContained(abs, root)) return false;
    let st;
    try {
      st = await lstat(abs);
    } catch {
      return false;
    }
    if (!st.isFile() || st.size !== f.bytes) return false;
    const data = await readFile(abs);
    if (createHash('sha256').update(data).digest('hex') !== f.sha256) return false;
  }
  return true;
}
