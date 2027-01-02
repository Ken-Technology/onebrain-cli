import { describe, expect, it } from 'vitest';
import {
  BOARD_MAX_BYTES,
  kindOfPath,
  ORIGINAL_MEDIA_TYPES,
  sniffOriginal,
} from '../../src/originals/sniff.ts';
import { zipEntryNames } from '../../src/originals/zip-names.ts';
import { BOARD, DOCM, DOCX, makeZip, PDF, PNG, XLSX } from './bytes.ts';

describe('kindOfPath', () => {
  it('reads the extension of the last segment, in any case', () => {
    expect(kindOfPath('handbook/plan.pdf')).toBe('pdf');
    expect(kindOfPath('handbook/Plan.PDF')).toBe('pdf');
    expect(kindOfPath('a/b.docx')).toBe('docx');
    expect(kindOfPath('a/b.xlsx')).toBe('xlsx');
    expect(kindOfPath('a/roadmap.board')).toBe('board');
  });
  it('answers null for every other name', () => {
    for (const path of ['a/b.md', 'a/b.png', 'a/b.docm', 'a/b', 'a.pdf/b', 'a/.pdf.txt']) {
      expect(kindOfPath(path)).toBeNull();
    }
  });
});

describe('zipEntryNames', () => {
  it('lists the names of the central directory', () => {
    expect(zipEntryNames(DOCX)).toEqual(['[Content_Types].xml', 'word/document.xml']);
  });
  it('answers null for bytes that are not a zip, a cut zip and a zip64 marker', () => {
    expect(zipEntryNames(PDF)).toBeNull();
    expect(zipEntryNames(DOCX.subarray(0, DOCX.length - 5))).toBeNull();
    const zip64 = Buffer.from(DOCX);
    zip64.writeUInt16LE(0xffff, zip64.length - 22 + 10);
    expect(zipEntryNames(zip64)).toBeNull();
    const outside = Buffer.from(DOCX);
    outside.writeUInt32LE(0x7fffffff, outside.length - 22 + 16);
    expect(zipEntryNames(outside)).toBeNull();
  });
  it('answers null when the end record counts fewer entries than the directory holds', () => {
    // The macro project is the third entry: a count of two would hide it from a names check.
    const hidden = Buffer.from(DOCM);
    hidden.writeUInt16LE(2, hidden.length - 22 + 8);
    hidden.writeUInt16LE(2, hidden.length - 22 + 10);
    expect(zipEntryNames(hidden)).toBeNull();
    expect(sniffOriginal('docx', hidden)).toBe('type_mismatch');
  });
});

describe('sniffOriginal', () => {
  it('accepts each type from its own bytes', () => {
    expect(sniffOriginal('pdf', PDF)).toBe('ok');
    expect(sniffOriginal('docx', DOCX)).toBe('ok');
    expect(sniffOriginal('xlsx', XLSX)).toBe('ok');
    expect(sniffOriginal('board', BOARD)).toBe('ok');
  });
  it('refuses bytes of another type, whatever the name says', () => {
    expect(sniffOriginal('pdf', PNG)).toBe('type_mismatch');
    expect(sniffOriginal('pdf', DOCX)).toBe('type_mismatch');
    expect(sniffOriginal('docx', XLSX)).toBe('type_mismatch');
    expect(sniffOriginal('xlsx', DOCX)).toBe('type_mismatch');
    expect(sniffOriginal('docx', makeZip(['mimetype', 'content.xml']))).toBe('type_mismatch');
    expect(sniffOriginal('pdf', new Uint8Array(0))).toBe('type_mismatch');
  });
  it('refuses a workbook or a document with a macro project, in any letter case', () => {
    expect(sniffOriginal('docx', DOCM)).toBe('macro');
    expect(sniffOriginal('xlsx', makeZip(['xl/workbook.xml', 'xl/VBAPROJECT.BIN']))).toBe('macro');
  });
  it('takes a board only as a JSON object with v 1 and an els array', () => {
    for (const text of ['[]', '{"v":2,"els":[]}', '{"v":1}', '{"v":1,"els":{}}', 'not json']) {
      expect(sniffOriginal('board', Buffer.from(text))).toBe('type_mismatch');
    }
    expect(sniffOriginal('board', Buffer.from([0xff, 0xfe, 0x7b]))).toBe('type_mismatch');
  });
  it('names the four media types and the board limit', () => {
    expect(ORIGINAL_MEDIA_TYPES.pdf).toBe('application/pdf');
    expect(ORIGINAL_MEDIA_TYPES.board).toBe('application/vnd.onebrain.board+json');
    expect(BOARD_MAX_BYTES).toBe(2_000_000);
  });
});
