import { inflateRawSync } from 'node:zlib';

/**
 * Minimal, dependency-free XLSX (Office Open XML spreadsheet) reader for catalogue import.
 *
 * Reads the first worksheet of a workbook into header-keyed string rows (same shape as the CSV
 * parser). Hard limits protect the server: decompressed size per ZIP entry is capped (zip-bomb
 * protection via zlib `maxOutputLength`), and row/column counts are capped while scanning.
 * Encrypted, ZIP64 and non-deflate archives are rejected with a clear message.
 *
 * ponytail: regex-based XML scanning of the sheet; a streaming SAX parser if files beyond the
 * configured limits ever need to be supported.
 */

export class XlsxFormatError extends Error {}

export interface XlsxLimits {
  /** Max decompressed bytes for any single workbook part (sheet XML, shared strings). */
  maxEntryBytes: number;
  /** Max data rows (excluding the header row). */
  maxRows: number;
  /** Max columns per row. */
  maxColumns: number;
}

export interface XlsxSheet {
  headers: string[];
  rows: Array<Record<string, string>>;
  /** Spreadsheet row number (1-based, as shown in Excel) for each entry in `rows`. */
  rowNumbers: number[];
}

interface ZipEntry {
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const MAX_ZIP_ENTRIES = 5000;

function readZipDirectory(buf: Buffer): Map<string, ZipEntry> {
  if (buf.length < 22) throw new XlsxFormatError('The file is too small to be an XLSX workbook.');

  let eocd = -1;
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new XlsxFormatError('The file is not a valid XLSX workbook (ZIP directory not found).');

  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new XlsxFormatError('ZIP64 workbooks are not supported. Re-save the file in Excel as a standard .xlsx.');
  }
  if (total > MAX_ZIP_ENTRIES) throw new XlsxFormatError('The workbook contains too many internal parts.');
  if (cdOffset + cdSize > buf.length) throw new XlsxFormatError('The workbook is truncated or corrupted.');

  const entries = new Map<string, ZipEntry>();
  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new XlsxFormatError('The workbook is corrupted (invalid ZIP directory entry).');
    }
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, {
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      uncompressedSize: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntry(buf: Buffer, name: string, entry: ZipEntry, maxBytes: number): string {
  if (entry.flags & 0x1) {
    throw new XlsxFormatError('Password-protected or encrypted workbooks are not supported.');
  }
  const lo = entry.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) {
    throw new XlsxFormatError(`The workbook is corrupted (missing data for ${name}).`);
  }
  const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new XlsxFormatError('The workbook is truncated or corrupted.');
  if (entry.uncompressedSize > maxBytes) {
    throw new XlsxFormatError(`The worksheet data is too large to import (${name}). Split the file into smaller workbooks.`);
  }

  const raw = buf.subarray(start, end);
  let out: Buffer;
  if (entry.method === 0) {
    out = raw;
  } else if (entry.method === 8) {
    try {
      // maxOutputLength enforces the real decompressed size, whatever the header claims.
      out = inflateRawSync(raw, { maxOutputLength: maxBytes });
    } catch {
      throw new XlsxFormatError(`The workbook part ${name} is corrupted or exceeds the size limit.`);
    }
  } else {
    throw new XlsxFormatError(`Unsupported compression method in workbook part ${name}.`);
  }
  if (out.length > maxBytes) {
    throw new XlsxFormatError(`The worksheet data is too large to import (${name}). Split the file into smaller workbooks.`);
  }
  return out.toString('utf8');
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, e: string) => {
    if (e[0] !== '#') return XML_ENTITIES[e];
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try {
      return String.fromCodePoint(code);
    } catch {
      return match;
    }
  });
}

function attributes(tagAttrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tagAttrs.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = decodeXml(m[2]);
  return out;
}

/** Concatenates every <t> run (rich text) inside a string item, ignoring phonetic hints. */
function textRuns(xml: string): string {
  const withoutPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let text = '';
  for (const m of withoutPhonetic.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) text += m[1] ?? '';
  return decodeXml(text);
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Normalises Excel numeric storage (e.g. 9.788174504829E12, 152.09999999999999) to plain text. */
function normaliseNumber(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  return String(Number(n.toPrecision(15)));
}

function resolveFirstSheetPath(entries: Map<string, ZipEntry>, read: (name: string) => string): string {
  const fallback = 'xl/worksheets/sheet1.xml';
  if (!entries.has('xl/workbook.xml')) {
    if (entries.has(fallback)) return fallback;
    throw new XlsxFormatError('The file is not an Excel workbook (xl/workbook.xml is missing).');
  }
  const workbook = read('xl/workbook.xml');
  const firstSheet = /<sheet\b([^>]*)\/?>/.exec(workbook);
  if (!firstSheet) throw new XlsxFormatError('The workbook does not contain any worksheets.');
  const relId = Object.entries(attributes(firstSheet[1])).find(([k]) => k === 'r:id' || k.endsWith(':id'))?.[1];

  if (relId && entries.has('xl/_rels/workbook.xml.rels')) {
    const rels = read('xl/_rels/workbook.xml.rels');
    for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
      const a = attributes(m[1]);
      if (a.Id === relId && a.Target) {
        const target = a.Target.startsWith('/') ? a.Target.slice(1) : `xl/${a.Target}`;
        if (entries.has(target)) return target;
      }
    }
  }
  if (entries.has(fallback)) return fallback;
  throw new XlsxFormatError('Unable to locate the first worksheet in the workbook.');
}

export function readXlsxFirstSheet(buf: Buffer, limits: XlsxLimits): XlsxSheet {
  const entries = readZipDirectory(buf);
  const read = (name: string) => {
    const entry = entries.get(name);
    if (!entry) throw new XlsxFormatError(`The workbook is missing ${name}.`);
    return readZipEntry(buf, name, entry, limits.maxEntryBytes);
  };

  const sheetPath = resolveFirstSheetPath(entries, read);

  const sharedStrings: string[] = [];
  if (entries.has('xl/sharedStrings.xml')) {
    for (const m of read('xl/sharedStrings.xml').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)) {
      sharedStrings.push(m[1] ? textRuns(m[1]) : '');
    }
  }

  const sheetXml = read(sheetPath);
  const sheetData = /<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/.exec(sheetXml)?.[1] ?? '';

  let headers: string[] | null = null;
  const rows: Array<Record<string, string>> = [];
  const rowNumbers: number[] = [];
  let lastRowNumber = 0;

  for (const rowMatch of sheetData.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowAttrs = attributes(rowMatch[1]);
    const rowNumber = rowAttrs.r ? parseInt(rowAttrs.r, 10) : lastRowNumber + 1;
    lastRowNumber = rowNumber;

    const values: string[] = [];
    let nextCol = 0;
    for (const cellMatch of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attributes(cellMatch[1]);
      const col = a.r ? columnIndex(a.r) : nextCol;
      nextCol = col + 1;
      const inner = cellMatch[2] ?? '';

      let value = '';
      if (a.t === 'inlineStr') {
        value = textRuns(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '');
      } else {
        const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        if (raw !== undefined) {
          const v = decodeXml(raw);
          if (a.t === 's') {
            const idx = Number(v);
            if (!Number.isInteger(idx) || idx < 0 || idx >= sharedStrings.length) {
              throw new XlsxFormatError(`The workbook is corrupted (invalid shared string reference in row ${rowNumber}).`);
            }
            value = sharedStrings[idx];
          } else if (a.t === 'b') {
            value = v === '1' ? 'true' : 'false';
          } else if (a.t === 'str' || a.t === 'e') {
            value = v;
          } else {
            value = normaliseNumber(v);
          }
        }
      }

      if (value.trim() === '') continue;
      if (col >= limits.maxColumns) {
        throw new XlsxFormatError(`Row ${rowNumber} has data beyond the maximum of ${limits.maxColumns} columns.`);
      }
      values[col] = value.trim();
    }

    if (!values.some((v) => v)) continue;

    if (!headers) {
      headers = Array.from(values, (v) => v ?? '');
      continue;
    }

    if (rows.length >= limits.maxRows) {
      throw new XlsxFormatError(`The worksheet exceeds the maximum of ${limits.maxRows} data rows. Split it into smaller files.`);
    }

    const record: Record<string, string> = {};
    headers.forEach((h, i) => {
      if (h) record[h] = values[i] ?? '';
    });
    rows.push(record);
    rowNumbers.push(rowNumber);
  }

  return { headers: (headers ?? []).filter(Boolean), rows, rowNumbers };
}
