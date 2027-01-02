const LOCAL_HEADER = 0x04034b50;
const DIRECTORY_ENTRY = 0x02014b50;
const END_OF_DIRECTORY = 0x06054b50;
const END_LENGTH = 22;
const ENTRY_LENGTH = 46;
const MAX_ENTRIES = 10_000;

/**
 * Names in a zip's central directory, or null if unreadable: no header or end record, zip64, too many
 * entries, a directory outside the bytes or not exactly filled (an undercount would hide entries). Nothing is
 * decompressed.
 */
export function zipEntryNames(bytes: Uint8Array): string[] | null {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < END_LENGTH || view.readUInt32LE(0) !== LOCAL_HEADER) return null;
  // The end record's comment is at most 65,535 bytes, so the record starts no lower than this.
  const lowest = Math.max(0, view.length - END_LENGTH - 0xffff);
  let end = -1;
  for (let at = view.length - END_LENGTH; at >= lowest; at -= 1) {
    if (view.readUInt32LE(at) === END_OF_DIRECTORY) {
      end = at;
      break;
    }
  }
  if (end === -1) return null;
  const count = view.readUInt16LE(end + 10);
  const size = view.readUInt32LE(end + 12);
  const start = view.readUInt32LE(end + 16);
  if (count === 0xffff || start === 0xffffffff || count > MAX_ENTRIES) return null;
  if (start + size > end) return null;
  const names: string[] = [];
  let at = start;
  for (let entry = 0; entry < count; entry += 1) {
    if (at + ENTRY_LENGTH > end || view.readUInt32LE(at) !== DIRECTORY_ENTRY) return null;
    const nameLength = view.readUInt16LE(at + 28);
    const extraLength = view.readUInt16LE(at + 30);
    const commentLength = view.readUInt16LE(at + 32);
    if (at + ENTRY_LENGTH + nameLength > end) return null;
    names.push(view.toString('utf8', at + ENTRY_LENGTH, at + ENTRY_LENGTH + nameLength));
    at += ENTRY_LENGTH + nameLength + extraLength + commentLength;
  }
  return at === start + size ? names : null;
}
