import { zipEntryNames } from './zip-names.ts';

export type OriginalKind = 'pdf' | 'docx' | 'xlsx' | 'board';

/** What file_blobs.media_type holds for each extension. */
export const ORIGINAL_MEDIA_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  board: 'application/vnd.onebrain.board+json',
} as const satisfies Record<OriginalKind, string>;
/** A board is One Brain's own JSON, parsed here to check it, so it gets a smaller limit. */
export const BOARD_MAX_BYTES = 2_000_000;

/** The kind the path's extension names, or null: the extension of the last segment, in any case. */
export function kindOfPath(path: string): OriginalKind | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const extension = dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
  return extension === 'pdf' ||
    extension === 'docx' ||
    extension === 'xlsx' ||
    extension === 'board'
    ? extension
    : null;
}

const PDF_START = Buffer.from('%PDF-', 'latin1');
const MAIN_PART = { docx: 'word/document.xml', xlsx: 'xl/workbook.xml' } as const;

function isBoard(bytes: Uint8Array): boolean {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const board = value as { v?: unknown; els?: unknown };
    return board.v === 1 && Array.isArray(board.els);
  } catch {
    return false;
  }
}

/** Whether the bytes are a file of this kind, from bytes alone; macro Office files are 'macro'. */
export function sniffOriginal(
  kind: OriginalKind,
  bytes: Uint8Array,
): 'ok' | 'type_mismatch' | 'macro' {
  if (kind === 'pdf') {
    const start = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 5));
    return start.equals(PDF_START) ? 'ok' : 'type_mismatch';
  }
  if (kind === 'board') return isBoard(bytes) ? 'ok' : 'type_mismatch';
  const names = zipEntryNames(bytes)?.map((name) => name.toLowerCase());
  if (!names?.includes(MAIN_PART[kind])) return 'type_mismatch';
  return names.some((name) => name.endsWith('vbaproject.bin')) ? 'macro' : 'ok';
}
