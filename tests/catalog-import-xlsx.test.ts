import './setup';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';
import { readXlsxFirstSheet, XlsxFormatError } from '../src/server/validation/xlsx-reader';
import {
  CATALOG_IMPORT_LIMITS,
  decodeCsvBytes,
  detectImportFormat,
  isSafeCoverImageReference,
  parseStrictDecimal,
  parseStrictInteger,
  validateCatalogHeaders,
} from '../src/server/validation/catalog-import';
import { catalogImportService } from '../src/server/services/catalog-import.service';
import { ConflictError, ValidationError } from '../src/server/errors';
import { db } from '../src/db';
import { products, inventory } from '../src/db/schema';
import { NextRequest } from 'next/server';
import { POST as importRoute } from '../src/app/api/admin/catalog/import/route';

/**
 * Prompt 4 — catalogue import: XLSX support, upload safety, strict validation, transactional commit.
 * Workbooks are generated in-test with a minimal ZIP writer (stored/deflated entries), mirroring the
 * Office Open XML layout written by Excel and Google Sheets.
 */

// ---------------------------------------------------------------------------
// Test helpers: minimal ZIP + XLSX writer
// ---------------------------------------------------------------------------
function zip(files: Record<string, string | Buffer>, opts: { deflate?: boolean; encryptedFlag?: boolean } = {}): Buffer {
  const deflate = opts.deflate ?? true;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const body = deflate ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name, 'utf8');
    const flags = opts.encryptedFlag ? 1 : 0;
    const method = deflate ? 8 : 0;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i: number) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

/**
 * Builds a workbook. Strings go to sharedStrings.xml (like Excel), numbers/booleans are typed cells.
 * `rows` are placed starting at Excel row 1; pass `null` to leave a blank row.
 */
function buildXlsx(rows: Array<Array<string | number | boolean | null> | null>, opts: { secondSheet?: boolean } = {}): Buffer {
  const shared: string[] = [];
  const sharedIndex = (s: string) => {
    let i = shared.indexOf(s);
    if (i < 0) i = shared.push(s) - 1;
    return i;
  };
  const rowXml = rows
    .map((row, r) => {
      if (!row) return '';
      const cells = row
        .map((v, c) => {
          const ref = `${colName(c)}${r + 1}`;
          if (v === null || v === '') return '';
          if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
          if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`;
          return `<c r="${ref}" t="s"><v>${sharedIndex(v)}</v></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');

  const files: Record<string, string> = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Catalogue" sheetId="1" r:id="rId1"/>${opts.secondSheet ? '<sheet name="Notes" sheetId="2" r:id="rId2"/>' : ''}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/catalogue-data.xml"/>${opts.secondSheet ? '<Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet1.xml"/>' : ''}</Relationships>`,
    'xl/worksheets/catalogue-data.xml': `<?xml version="1.0"?><worksheet><sheetData>${rowXml}</sheetData></worksheet>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst count="${shared.length}">${shared.map((s) => `<si><t xml:space="preserve">${xmlEscape(s)}</t></si>`).join('')}</sst>`,
  };
  if (opts.secondSheet) {
    files['xl/worksheets/sheet1.xml'] = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>NOT THE CATALOGUE</t></is></c></row></sheetData></worksheet>';
  }
  return zip(files);
}

const LIMITS = {
  maxEntryBytes: CATALOG_IMPORT_LIMITS.maxXlsxEntryBytes,
  maxRows: CATALOG_IMPORT_LIMITS.maxRows,
  maxColumns: CATALOG_IMPORT_LIMITS.maxColumns,
};
const sheetOf = (buf: Buffer, limits = LIMITS) => ({ ...readXlsxFirstSheet(buf, limits), format: 'xlsx' as const });

/** Valid ISBN-13 from a 12-digit body. */
function isbn13(body12: string): string {
  const sum = [...body12].reduce((acc, d, i) => acc + Number(d) * (i % 2 ? 3 : 1), 0);
  return body12 + ((10 - (sum % 10)) % 10);
}

const HEADER = ['Title', 'ISBN', 'SKU', 'Category', 'Publisher', 'Author', 'Edition', 'Academic Year', 'Grade', 'Subject', 'MRP', 'Selling Price', 'Approved'];
const validRow = (sku: string, isbn: string | number, extra: Partial<Record<string, any>> = {}) => {
  const base: Record<string, any> = {
    Title: `Mathematics Textbook ${sku}`,
    ISBN: isbn,
    SKU: sku,
    Category: 'Textbooks',
    Publisher: 'NCERT',
    Author: 'NCERT Editorial Board',
    Edition: '2026 Revised',
    'Academic Year': '2026-27',
    Grade: 'Class 10',
    Subject: 'Mathematics',
    MRP: 160,
    'Selling Price': 152,
    Approved: false,
    ...extra,
  };
  return HEADER.map((h) => base[h]);
};
const csvLine = (cells: Array<string | number | boolean>) => cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',');

// ---------------------------------------------------------------------------

describe('Prompt 4: catalogue import — XLSX, upload safety & strict validation', () => {
  describe('XLSX reader', () => {
    it('reads the first worksheet via workbook relationships, ignoring other sheets', () => {
      const sheet = readXlsxFirstSheet(buildXlsx([HEADER, validRow('ABPS-MTH-10', '978-81-7450-482-1')], { secondSheet: true }), LIMITS);
      assert.deepEqual(sheet.headers, HEADER);
      assert.equal(sheet.rows.length, 1);
      assert.equal(sheet.rows[0].SKU, 'ABPS-MTH-10');
      assert.equal(sheet.rows[0].ISBN, '978-81-7450-482-1');
    });

    it('converts numeric ISBNs (including scientific notation storage), booleans and prices to text', () => {
      const xml = buildXlsx([HEADER, validRow('ABPS-A', 9788174504829), validRow('ABPS-B', '9788174504829')]);
      const sheet = readXlsxFirstSheet(xml, LIMITS);
      assert.equal(sheet.rows[0].ISBN, '9788174504829');
      assert.equal(sheet.rows[0].Approved, 'false');
      assert.equal(sheet.rows[0].MRP, '160');

      // Excel can store large integers as 9.788174504829E12 and decimals with binary noise.
      const raw = zip({
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ISBN</t></is></c><c r="B1" t="inlineStr"><is><t>MRP</t></is></c></row>' +
          '<row r="2"><c r="A2"><v>9.788174504829E12</v></c><c r="B2"><v>152.09999999999999</v></c></row></sheetData></worksheet>',
      });
      const s2 = readXlsxFirstSheet(raw, LIMITS);
      assert.equal(s2.rows[0].ISBN, '9788174504829');
      assert.equal(s2.rows[0].MRP, '152.1');
    });

    it('handles rich-text shared strings, inline strings, XML entities, sparse cells and blank rows', () => {
      const raw = zip({
        'xl/sharedStrings.xml':
          '<sst><si><r><t>Physics </t></r><r><rPr><b/></rPr><t>Part 1</t></r><rPh><t>IGNORED</t></rPh></si><si><t>Tom &amp; Jerry &lt;Ed.&gt; &#8377;</t></si></sst>',
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData>' +
          '<row r="1"><c r="A1" t="inlineStr"><is><t>Title</t></is></c><c r="C1" t="inlineStr"><is><t>Author</t></is></c></row>' +
          '<row r="3"><c r="A3" t="s"><v>0</v></c><c r="C3" t="s"><v>1</v></c></row>' +
          '<row r="4"><c t="inlineStr"><is><t>No refs</t></is></c><c/><c t="inlineStr"><is><t>Third</t></is></c></row>' +
          '</sheetData></worksheet>',
      });
      const sheet = readXlsxFirstSheet(raw, LIMITS);
      assert.deepEqual(sheet.headers, ['Title', 'Author']);
      assert.equal(sheet.rows[0].Title, 'Physics Part 1');
      assert.equal(sheet.rows[0].Author, 'Tom & Jerry <Ed.> ₹');
      assert.deepEqual(sheet.rowNumbers, [3, 4], 'Excel row numbers are preserved across blank rows');
      assert.equal(sheet.rows[1].Author, 'Third');
    });

    it('rejects corrupted, truncated and non-ZIP workbooks', () => {
      const good = buildXlsx([HEADER, validRow('ABPS-A', '9788174504829')]);
      assert.throws(() => readXlsxFirstSheet(Buffer.from('not a zip at all, just text'), LIMITS), XlsxFormatError);
      assert.throws(() => readXlsxFirstSheet(good.subarray(0, good.length - 40), LIMITS), XlsxFormatError);
      const noWorkbook = zip({ 'docProps/app.xml': '<Properties/>' });
      assert.throws(() => readXlsxFirstSheet(noWorkbook, LIMITS), /not an Excel workbook/);
    });

    it('rejects encrypted entries and invalid shared-string references', () => {
      const encrypted = zip({ 'xl/worksheets/sheet1.xml': '<worksheet/>' }, { encryptedFlag: true });
      assert.throws(() => readXlsxFirstSheet(encrypted, LIMITS), /Password-protected or encrypted/);

      const badRef = zip({
        'xl/sharedStrings.xml': '<sst><si><t>Title</t></si></sst>',
        'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>7</v></c></row></sheetData></worksheet>',
      });
      assert.throws(() => readXlsxFirstSheet(badRef, LIMITS), /invalid shared string reference/);
    });

    it('stops zip bombs: decompressed size is capped regardless of the declared size', () => {
      const bomb = zip({ 'xl/worksheets/sheet1.xml': Buffer.alloc(2 * 1024 * 1024, 0x20) });
      assert.ok(bomb.length < 10 * 1024, 'compressed payload is tiny');
      assert.throws(() => readXlsxFirstSheet(bomb, { ...LIMITS, maxEntryBytes: 64 * 1024 }), /too large|size limit/);
    });

    it('enforces row and column limits while scanning', () => {
      const many = buildXlsx([HEADER, ...Array.from({ length: 6 }, (_, i) => validRow(`ABPS-${i}`, '9788174504829'))]);
      assert.throws(() => readXlsxFirstSheet(many, { ...LIMITS, maxRows: 5 }), /maximum of 5 data rows/);
      const wide = buildXlsx([Array.from({ length: 12 }, (_, i) => `Col${i}`)]);
      assert.throws(() => readXlsxFirstSheet(wide, { ...LIMITS, maxColumns: 10 }), /maximum of 10 columns/);
    });
  });

  describe('upload format detection & decoding', () => {
    const xlsx = buildXlsx([HEADER]);
    const text = new TextEncoder().encode('Title,ISBN\n');

    it('detects formats from content and rejects mismatches and unsupported files', () => {
      assert.equal(detectImportFormat('catalogue.xlsx', xlsx), 'xlsx');
      assert.equal(detectImportFormat('catalogue.CSV', text), 'csv');
      assert.throws(() => detectImportFormat('catalogue.xlsx', text), /not a valid Excel workbook/);
      assert.throws(() => detectImportFormat('catalogue.csv', xlsx), /compressed workbook, not CSV/);
      assert.throws(() => detectImportFormat('legacy.xls', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0])), /Legacy \.xls/);
      assert.throws(() => detectImportFormat('report.pdf', new TextEncoder().encode('%PDF-1.7')), /Unsupported file type/);
    });

    it('accepts UTF-8 (with BOM) and rejects invalid UTF-8 or binary CSV content', () => {
      assert.ok(decodeCsvBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('Title\n')])).includes('Title'));
      assert.throws(() => decodeCsvBytes(new Uint8Array([0x54, 0xff, 0xfe, 0x41])), /not valid UTF-8/);
      assert.throws(() => decodeCsvBytes(new TextEncoder().encode('Title\u0000,ISBN')), /binary data/);
    });
  });

  describe('strict field parsing', () => {
    it('prices: currency prefixes and separators allowed; signs, letters, >2 decimals rejected', () => {
      assert.equal(parseStrictDecimal('₹1,250.50'), 1250.5);
      assert.equal(parseStrictDecimal('Rs. 99'), 99);
      assert.equal(parseStrictDecimal('-5'), null, 'negative values were previously read as 5');
      assert.equal(parseStrictDecimal('12.345'), null);
      assert.equal(parseStrictDecimal('1e3'), null);
      assert.equal(parseStrictDecimal('12abc'), null);
    });

    it('integers: no decimals, signs or trailing text', () => {
      assert.equal(parseStrictInteger('50'), 50);
      assert.equal(parseStrictInteger('2.5'), null, 'previously read as 25');
      assert.equal(parseStrictInteger('-3'), null);
      assert.equal(parseStrictInteger('12abc'), null);
    });

    it('cover images: only http(s) URLs and application paths', () => {
      assert.ok(isSafeCoverImageReference('/images/books/math10.jpg'));
      assert.ok(isSafeCoverImageReference('https://cdn.example.com/a.jpg'));
      assert.ok(!isSafeCoverImageReference('//evil.example.com/a.jpg'));
      assert.ok(!isSafeCoverImageReference('javascript:alert(1)'));
      assert.ok(!isSafeCoverImageReference('data:image/svg+xml;base64,AAAA'));
      assert.ok(!isSafeCoverImageReference('/images/a.jpg" onerror="x'));
    });

    it('headers: missing required and duplicate columns are file errors; unknown columns are warnings', () => {
      const missing = validateCatalogHeaders(['Title', 'ISBN', 'SKU']);
      assert.match(missing.errors[0], /Missing required column\(s\): Category, Publisher/);
      const dup = validateCatalogHeaders([...HEADER, 'item_code']);
      assert.match(dup.errors[0], /"SKU" and "item_code" both map to the same field/);
      const unknown = validateCatalogHeaders([...HEADER, 'Internal Notes']);
      assert.deepEqual(unknown.errors, []);
      assert.match(unknown.warnings[0], /Internal Notes/);
    });
  });

  describe('dry-run preview (offline validation)', () => {
    it('XLSX end-to-end: valid rows, invalid ISBN, duplicate SKU, spreadsheet errors, exact row numbers', async () => {
      const raw = buildXlsx([
        HEADER,
        validRow('ABPS-MTH-10', 9788174504821),
        null, // blank Excel row 3
        validRow('ABPS-SCI-10', '978-81-7450-482-9'), // bad check digit (correct digit is 1)
        validRow('ABPS-MTH-10', isbn13('978817450493')), // duplicate SKU
        validRow('ABPS-ENG-10', isbn13('978817450494'), { Title: '#REF!' }),
      ]);
      const preview = await catalogImportService.previewImport(sheetOf(raw), { checkDatabase: false });

      assert.equal(preview.sourceFormat, "xlsx"); 
      assert.equal(preview.totalRows, 4);
      assert.equal(preview.validCount, 1);
      assert.equal(preview.invalidCount, 3);
      assert.equal(preview.validRows[0].rowNumber, 2);
      const byRow = Object.fromEntries(preview.invalidRows.map((r) => [r.rowNumber, r.errors.join(' | ')]));
      assert.match(byRow[4], /Invalid ISBN/);
      assert.match(byRow[5], /Duplicate SKU 'ABPS-MTH-10'.*first defined on row 2/);
      assert.match(byRow[6], /spreadsheet error value #REF!/);
      assert.equal(preview.duplicates?.skuInFile, 1);
    });

    it('blocks unsafe fixture data arriving via XLSX', async () => {
      const raw = buildXlsx([
        HEADER,
        validRow('STG-MATH-10', isbn13('978817450495')),
        validRow('ABPS-FIX-1', isbn13('978817450496'), { Title: 'Algebra [STAGING FIXTURE]' }),
      ]);
      const preview = await catalogImportService.previewImport(sheetOf(raw), { checkDatabase: false });
      assert.equal(preview.validCount, 0);
      assert.match(preview.invalidRows[0].errors.join(' '), /synthetic staging prefix/);
      assert.match(preview.invalidRows[1].errors.join(' '), /synthetic demo placeholder/);
    });

    it('CSV: strict numbers, booleans, image references and academic-year warnings', async () => {
      const header = [...HEADER, 'Bulk Discount %', 'Bulk Threshold', 'Pages', 'Cover Image URL', 'Featured'];
      const rows = [
        [...validRow('ABPS-OK', isbn13('978817450497'), { MRP: '₹1,250.00', 'Selling Price': '1200', 'Academic Year': '2026' }), '10', '50', '320', '/images/m.jpg', 'yes'],
        [...validRow('ABPS-NEG', isbn13('978817450498'), { MRP: '-5', 'Selling Price': '-5' }), '', '', '', '', ''],
        [...validRow('ABPS-THR', isbn13('978817450499')), '10', '2.5', '12abc', '//evil.example/x.png', 'maybe'],
      ];
      const csv = [csvLine(header), ...rows.map(csvLine)].join('\n');
      const preview = await catalogImportService.previewImport(csv, { checkDatabase: false });

      assert.equal(preview.validCount, 1);
      assert.equal(preview.validRows[0].mrp, 1250);
      assert.equal(preview.validRows[0].isFeatured, true);
      assert.ok(preview.validRows[0].warnings.some((w) => /Academic year '2026'/.test(w)));

      const neg = preview.invalidRows.find((r) => r.sku === 'ABPS-NEG')!.errors.join(' ');
      assert.match(neg, /Invalid MRP '-5'/);
      assert.match(neg, /Invalid Selling Price '-5'/);

      const thr = preview.invalidRows.find((r) => r.sku === 'ABPS-THR')!.errors.join(' ');
      assert.match(thr, /Invalid bulk threshold '2.5'/);
      assert.match(thr, /Pages '12abc'/);
      assert.match(thr, /Invalid cover image reference/);
      assert.match(thr, /Featured value 'maybe' is invalid/);
    });

    it('a file missing required columns is blocked at file level without row processing', async () => {
      const preview = await catalogImportService.previewImport('Title,ISBN,SKU\n"Maths",9788174504829,ABPS-1', { checkDatabase: false });
      assert.equal(preview.hasBlockingErrors, true);
      assert.equal(preview.validCount, 0);
      assert.match(preview.fileErrors![0], /Missing required column/);
    });

    it('rejects imports above the row limit', async () => {
      const lines = [csvLine(HEADER)];
      for (let i = 0; i <= CATALOG_IMPORT_LIMITS.maxRows; i++) lines.push(csvLine(validRow(`ABPS-L-${i}`, '9788174504829')));
      await assert.rejects(catalogImportService.previewImport(lines.join('\n'), { checkDatabase: false }), (err: any) =>
        err instanceof ValidationError && /maximum per import is 5000/.test(err.message)
      );
    });

    it('validates a full-size import (5,000 unique rows) within a reasonable time', async () => {
      const lines = [csvLine(HEADER)];
      for (let i = 0; i < CATALOG_IMPORT_LIMITS.maxRows; i++) {
        lines.push(csvLine(validRow(`ABPS-BULK-${i}`, isbn13(`979${String(i).padStart(9, '0')}`))));
      }
      const csv = lines.join('\n');
      assert.ok(Buffer.byteLength(csv) < CATALOG_IMPORT_LIMITS.maxFileBytes, 'fits within the upload limit');
      const started = Date.now();
      const preview = await catalogImportService.previewImport(csv, { checkDatabase: false });
      assert.equal(preview.validCount, CATALOG_IMPORT_LIMITS.maxRows);
      assert.equal(preview.invalidCount, 0);
      assert.ok(Date.now() - started < 10000, 'full-size validation should finish well within 10s');
    });
  });

  describe('database collision checks & transactional commit (stubbed DB)', () => {
    const originalSelect = (db as any).select;
    const originalTransaction = (db as any).transaction;
    afterEach(() => {
      (db as any).select = originalSelect;
      (db as any).transaction = originalTransaction;
    });

    it('preview: existing SKUs (any case, including archived) block; existing ISBNs warn', async () => {
      (db as any).select = (fields: any) => ({
        from: () => ({
          where: async () => {
            if ('slug' in fields) return [{ id: 'cat-1', name: 'Textbooks', slug: 'textbooks' }];
            if ('deletedAt' in fields) {
              return [
                { id: 'p-1', title: 'Old Maths', sku: 'abps-mth-10', deletedAt: null },
                { id: 'p-2', title: 'Retired Science', sku: 'ABPS-SCI-10', deletedAt: '2026-01-01T00:00:00Z' },
              ];
            }
            return [{ id: 'p-3', sku: 'ABPS-OTHER', title: 'Existing English', isbn: isbn13('978817450400') }];
          },
        }),
      });

      const csv = [
        csvLine(HEADER),
        csvLine(validRow('ABPS-MTH-10', isbn13('978817450401'))),
        csvLine(validRow('ABPS-SCI-10', isbn13('978817450402'))),
        csvLine(validRow('ABPS-ENG-10', isbn13('978817450400'))),
      ].join('\n');
      const preview = await catalogImportService.previewImport(csv, { checkDatabase: true });

      assert.equal(preview.validCount, 1);
      assert.equal(preview.duplicates?.skuInCatalog, 2);
      assert.equal(preview.duplicates?.isbnInCatalog, 1);
      assert.match(preview.invalidRows[0].errors.join(' '), /already exists in production catalog/);
      assert.match(preview.invalidRows[1].errors.join(' '), /archived product/);
      assert.ok(preview.validRows[0].warnings.some((w) => /already used by catalogue product "Existing English"/.test(w)));
      assert.equal(preview.validRows[0].categoryId, 'cat-1', 'real category id from the database');
    });

    it('preview fails closed when the catalogue cannot be checked (no placeholder categories)', async () => {
      (db as any).select = () => ({ from: () => ({ where: async () => { throw new Error('connection refused'); } }) });
      const csv = [csvLine(HEADER), csvLine(validRow('ABPS-MTH-10', isbn13('978817450401')))].join('\n');
      await assert.rejects(catalogImportService.previewImport(csv, { checkDatabase: true }), ValidationError);
    });

    const validItems = async () => {
      const csv = [csvLine(HEADER), csvLine(validRow('ABPS-A', isbn13('978817450410'))), csvLine(validRow('ABPS-B', isbn13('978817450411'), { Approved: true }))].join('\n');
      return (await catalogImportService.previewImport(csv, { checkDatabase: false })).validRows;
    };

    it('commit: one transaction, products only, approval follows the row flags', async () => {
      const inserted: any[] = [];
      const tablesWritten: unknown[] = [];
      (db as any).transaction = async (cb: any) =>
        cb({
          select: () => ({ from: () => ({ where: async () => [] }) }),
          insert: (table: any) => {
            tablesWritten.push(table);
            return {
              values: (vals: any[]) => {
                inserted.push(...vals);
                return { returning: async () => vals.map((v, i) => ({ id: `new-${i}`, sku: v.sku, title: v.title, isAbpsApproved: v.isAbpsApproved })) };
              },
            };
          },
        });

      const result = await catalogImportService.commitImport(await validItems(), { userId: 'admin-1', role: 'admin' });
      assert.equal(result.importedCount, 2);
      assert.equal(result.approvedCount, 1);
      assert.equal(result.pendingReviewCount, 1);
      assert.ok(!tablesWritten.includes(inventory));
      assert.deepEqual(tablesWritten, [products], 'only the products table is written (single multi-row insert)');
    });

    it('commit: an SKU collision found inside the transaction aborts everything', async () => {
      let insertCalled = false;
      (db as any).transaction = async (cb: any) =>
        cb({
          select: () => ({ from: () => ({ where: async () => [{ sku: 'ABPS-A' }] }) }),
          insert: () => {
            insertCalled = true;
            return { values: () => ({ returning: async () => [] }) };
          },
        });
      await assert.rejects(catalogImportService.commitImport(await validItems(), { userId: 'admin-1', role: 'admin' }), ConflictError);
      assert.equal(insertCalled, false);
    });

    it('commit: a unique-violation race is reported as a conflict, not a server error', async () => {
      (db as any).transaction = async () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint "products_sku_unique"'), { code: '23505' });
      };
      await assert.rejects(catalogImportService.commitImport(await validItems(), { userId: 'admin-1', role: 'admin' }), ConflictError);
    });
  });

  describe('import API route', () => {
    const originalSelect = (db as any).select;
    afterEach(() => {
      (db as any).select = originalSelect;
    });
    const stubCatalogue = () => {
      (db as any).select = (fields: any) => ({
        from: () => ({
          where: async () => ('slug' in fields ? [{ id: 'cat-1', name: 'Textbooks', slug: 'textbooks' }] : []),
        }),
      });
    };
    const as = (role: string) => ({ 'x-user-id': `u-${role}`, 'x-user-role': role, 'x-user-email': `${role}@test.local` });
    const upload = (name: string, bytes: Buffer, role = 'admin', extra: Record<string, string> = {}) => {
      const form = new FormData();
      form.set('file', new File([new Uint8Array(bytes)], name));
      for (const [k, v] of Object.entries(extra)) form.set(k, v);
      return new NextRequest('https://x.test/api/admin/catalog/import', { method: 'POST', headers: as(role), body: form });
    };

    it('only admins can import', async () => {
      const res = await importRoute(upload('c.xlsx', buildXlsx([HEADER]), 'branch_admin'));
      assert.equal(res.status, 403);
    });

    it('rejects oversized uploads with 413 before parsing', async () => {
      const req = new NextRequest('https://x.test/api/admin/catalog/import', {
        method: 'POST',
        headers: { ...as('admin'), 'content-type': 'application/json', 'content-length': String(CATALOG_IMPORT_LIMITS.maxFileBytes * 2) },
        body: '{}',
      });
      assert.equal((await importRoute(req)).status, 413);
      const big = Buffer.alloc(CATALOG_IMPORT_LIMITS.maxFileBytes + 1, 0x41);
      assert.equal((await importRoute(upload('big.csv', big))).status, 413);
    });

    it('previews an uploaded XLSX workbook (dry run, nothing written)', async () => {
      stubCatalogue();
      const res = await importRoute(upload('catalogue.xlsx', buildXlsx([HEADER, validRow('ABPS-MTH-10', '978-81-7450-482-1')])));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.data.sourceFormat, 'xlsx');
      assert.equal(json.data.validCount, 1);
    });

    it('rejects unsupported or disguised files with 400', async () => {
      assert.equal((await importRoute(upload('report.pdf', Buffer.from('%PDF-1.7')))).status, 400);
      assert.equal((await importRoute(upload('catalogue.xlsx', Buffer.from('Title,ISBN\n')))).status, 400);
    });

    it('a commit with invalid rows is refused with 422 and the re-validated preview', async () => {
      stubCatalogue();
      const raw = buildXlsx([HEADER, validRow('ABPS-MTH-10', '978-81-7450-482-9')]); // bad checksum
      const res = await importRoute(upload('catalogue.xlsx', raw, 'admin', { dryRun: 'false' }));
      assert.equal(res.status, 422);
      const json = await res.json();
      assert.equal(json.success, false);
      assert.equal(json.error.details.invalidCount, 1);
    });
  });
});
