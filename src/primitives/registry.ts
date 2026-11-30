// The engine-owned primitives a workflow script can call beside agent(): one row per primitive.
// Registration (script scan, meta.params declared<=>used, run-time overrides) is driven from this
// table so every primitive gets the same checks and the same message shapes.
//
// The sandbox child cannot import this file (see guards.ts: no local value imports there), so
// guards.ts and child-entry.ts keep their own inline name lists; tests pin them equal to this table.

import type { PrimitiveKind } from '../types.js';

export interface PrimitiveDescriptor {
  /** The script-visible function name. */
  name: string;
  /** Events/usage/pricing kind. */
  kind: PrimitiveKind;
  /** The `meta.params.<block>.<label>` block (and the run-time `overrides.<block>`) it is declared under. */
  block: string;
  /** Prefix of its `<PREFIX>_UNDECLARED` / `<PREFIX>_DECLARED_NOT_IN_SCRIPT` codes. */
  codePrefix: string;
  /** The keys its options object may carry (anything else is refused at registration). */
  dataKeys: readonly string[];
  /** Which rule `checkPrimitiveModelType` (providers.ts) applies to its declared model. */
  typeCheck: PrimitiveTypeCheck;
}

/** The model-type rules `checkPrimitiveModelType` knows, besides `'agent'`. */
export type PrimitiveTypeCheck = 'decision' | 'image' | 'audio';

/** Order matters: registration reports the first problem in this order. */
export const PRIMITIVES = [
  { name: 'decide', kind: 'decide', block: 'decisions', codePrefix: 'DECISION', dataKeys: ['state', 'questions'], typeCheck: 'decision' },
  { name: 'generateImage', kind: 'image', block: 'images', codePrefix: 'IMAGE', dataKeys: ['prompt', 'inputImages', 'outDir'], typeCheck: 'image' },
  { name: 'generateAudio', kind: 'audio', block: 'audio', codePrefix: 'AUDIO', dataKeys: ['prompt', 'outDir'], typeCheck: 'audio' },
] as const satisfies readonly PrimitiveDescriptor[];

export type PrimitiveName = (typeof PRIMITIVES)[number]['name'];
export type PrimitiveBlock = (typeof PRIMITIVES)[number]['block'];

export const PRIMITIVE_NAMES: readonly PrimitiveName[] = PRIMITIVES.map((p) => p.name);
export const PRIMITIVE_BLOCKS: readonly PrimitiveBlock[] = PRIMITIVES.map((p) => p.block);

export function primitiveByName(name: string): (typeof PRIMITIVES)[number] | undefined {
  return PRIMITIVES.find((p) => p.name === name);
}

/** The labels a script's primitive calls use, per primitive name. */
export type PrimitiveLabels = { [N in PrimitiveName]: string[] };
