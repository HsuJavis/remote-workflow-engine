// agent()'s `attachments`: workspace files handed to the model with the prompt — images, PDFs,
// audio and video. Read here once (contained, not following symlinks, capped, typed by their own
// bytes), so the resume key hashes exactly the bytes the gateway then sends.
import { extname } from 'node:path';
import { codedError } from './errors.js';
import { readContainedFile, sniffMime, sniffInputAudio } from './direct-models/image-files.js';

export type AttachmentKind = 'image' | 'pdf' | 'audio' | 'video';

export interface LoadedAttachment {
  /** Workspace-relative, as the script wrote it. */
  path: string;
  kind: AttachmentKind;
  mimeType: string;
  /** For audio: OpenRouter's `input_audio.format` word (mp3, wav, …). */
  format?: string;
  bytes: number;
  sha256: string;
  data: Buffer;
}

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_TOTAL_BYTES = 32 * 1024 * 1024;

/** The catalog input modality each kind needs (OpenRouter's `input_modalities` words). */
export const ATTACHMENT_MODALITY: Record<AttachmentKind, string> = { image: 'image', pdf: 'file', audio: 'audio', video: 'video' };

type Sniffed = { kind: AttachmentKind; mimeType: string; format?: string };

/** Types an attachment by its bytes. MP4-family (`ftyp`) files are audio for an M4A/M4B brand and
 *  video otherwise; a WebM/Matroska file is video. */
export function sniffAttachment(data: Buffer): Sniffed | null {
  const image = sniffMime(data);
  if (image !== null) return { kind: 'image', mimeType: image };
  if (data.length >= 5 && data.toString('ascii', 0, 5) === '%PDF-') return { kind: 'pdf', mimeType: 'application/pdf' };
  if (data.length >= 12 && data.toString('ascii', 4, 8) === 'ftyp') {
    const brand = data.toString('ascii', 8, 12);
    if (brand === 'M4A ' || brand === 'M4B ') return { kind: 'audio', mimeType: 'audio/mp4', format: 'm4a' };
    return { kind: 'video', mimeType: brand === 'qt  ' ? 'video/quicktime' : 'video/mp4' };
  }
  if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return { kind: 'video', mimeType: 'video/webm' };
  const audio = sniffInputAudio(data);
  if (audio !== null) {
    const mime = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', webm: 'audio/webm' }[audio];
    return { kind: 'audio', mimeType: mime, format: audio };
  }
  return null;
}

function invalid(label: string, rule: string): never {
  throw codedError('PRIMITIVE_INPUT_INVALID', `PRIMITIVE_INPUT_INVALID: agent '${label}': attachments ${rule}`);
}

/** Validates `opts.attachments` and reads every file. Refusals: PRIMITIVE_INPUT_INVALID (shape,
 *  count, total size) and IMAGE_PATH_REFUSED (escape, not a regular file, too large, unknown type). */
export async function loadAttachments(root: string, label: string, raw: unknown): Promise<LoadedAttachment[]> {
  if (!Array.isArray(raw) || raw.length === 0) invalid(label, 'must be a non-empty array of workspace-relative paths');
  if (raw.length > MAX_ATTACHMENTS) invalid(label, `must have at most ${MAX_ATTACHMENTS} entries`);
  const out: LoadedAttachment[] = [];
  let total = 0;
  for (const [i, p] of raw.entries()) {
    if (typeof p !== 'string' || p.length === 0 || Buffer.byteLength(p) > 1024) invalid(label, `[${i}] must be a non-empty path of at most 1024 bytes`);
    let sniffed: Sniffed | undefined;
    const read = await readContainedFile(root, p, MAX_ATTACHMENT_BYTES, (d) => { const s = sniffAttachment(d); sniffed = s ?? undefined; return s?.mimeType ?? null; }, `attachments ${p}`, 'agent');
    total += read.data.length;
    if (total > MAX_ATTACHMENTS_TOTAL_BYTES) invalid(label, `exceed ${MAX_ATTACHMENTS_TOTAL_BYTES} bytes in total`);
    out.push({ path: p, kind: sniffed!.kind, mimeType: sniffed!.mimeType, ...(sniffed!.format !== undefined ? { format: sniffed!.format } : {}), bytes: read.data.length, sha256: read.sha256, data: read.data });
  }
  return out;
}

/** A file name to show the provider (PDF parts carry one): the path's last segment. */
export function attachmentFilename(a: LoadedAttachment): string {
  const base = a.path.split('/').pop() ?? 'file';
  return extname(base) === '' && a.kind === 'pdf' ? `${base}.pdf` : base;
}

/** The OpenAI chat-completions content part for one attachment (OpenRouter's documented shapes). */
export function openAiContentPart(a: LoadedAttachment): Record<string, unknown> {
  const b64 = a.data.toString('base64');
  switch (a.kind) {
    case 'image': return { type: 'image_url', image_url: { url: `data:${a.mimeType};base64,${b64}` } };
    case 'pdf': return { type: 'file', file: { filename: attachmentFilename(a), file_data: `data:application/pdf;base64,${b64}` } };
    case 'audio': return { type: 'input_audio', input_audio: { data: b64, format: a.format ?? 'wav' } };
    case 'video': return { type: 'video_url', video_url: { url: `data:${a.mimeType};base64,${b64}` } };
  }
}

/** The Anthropic content block for an image or a PDF; `null` for audio/video (no such block). */
export function anthropicContentBlock(a: LoadedAttachment): Record<string, unknown> | null {
  const b64 = a.data.toString('base64');
  if (a.kind === 'image') return { type: 'image', source: { type: 'base64', media_type: a.mimeType, data: b64 } };
  if (a.kind === 'pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } };
  return null;
}
