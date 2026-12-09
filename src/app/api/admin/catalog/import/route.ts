import { NextRequest } from 'next/server';
import { catalogImportService } from '@/server/services/catalog-import.service';
import { extractAuthContext, requireAuth, requireRole } from '@/server/auth/guard';
import { handleApiError, successResponse } from '@/server/utils/api-response';
import { AppError, BusinessRuleError, ValidationError } from '@/server/errors';
import {
  CATALOG_IMPORT_LIMITS,
  ParsedCatalogSheet,
  decodeCsvBytes,
  detectImportFormat,
} from '@/server/validation/catalog-import';
import { readXlsxFirstSheet, XlsxFormatError } from '@/server/validation/xlsx-reader';

const MAX_MB = CATALOG_IMPORT_LIMITS.maxFileBytes / (1024 * 1024);

function tooLarge(): AppError {
  return new AppError(`The upload exceeds the ${MAX_MB} MB limit. Split the catalogue into smaller files.`, 413, 'PAYLOAD_TOO_LARGE');
}

/** Turns uploaded bytes into a parsed sheet, rejecting unsupported, malformed or oversized content. */
function parseUpload(fileName: string, bytes: Uint8Array): string | ParsedCatalogSheet {
  try {
    const format = detectImportFormat(fileName, bytes);
    if (format === 'csv') {
      return decodeCsvBytes(bytes);
    }
    const sheet = readXlsxFirstSheet(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      maxEntryBytes: CATALOG_IMPORT_LIMITS.maxXlsxEntryBytes,
      maxRows: CATALOG_IMPORT_LIMITS.maxRows,
      maxColumns: CATALOG_IMPORT_LIMITS.maxColumns,
    });
    return { ...sheet, format: 'xlsx' };
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof XlsxFormatError || err instanceof Error) {
      throw new ValidationError(err.message);
    }
    throw new ValidationError('The uploaded file could not be read.');
  }
}

export async function GET(req: NextRequest) {
  try {
    const ctx = requireAuth(await extractAuthContext(req));
    requireRole(ctx, ['admin']);

    const templateCsv = [
      'Title,ISBN,SKU,Category,Publisher,Author,Edition,Academic Year,Grade,Subject,MRP,Selling Price,Bulk Discount %,Bulk Threshold,Description,Cover Image URL,Language,Pages,Weight (g),Featured,Approved,Status',
      'Mathematics Exemplar Problems Class 10,978-81-7450-482-1,NCERT-EXM-MTH10,Textbooks,NCERT,NCERT Editorial Board,2026 Revised,2026-27,Class 10,Mathematics,160.00,150.00,10,25,Official curriculum problem bank for Class 10,/file.svg,English,280,380,false,false,in_stock',
    ].join('\r\n');

    return new Response(templateCsv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="abps-catalog-import-template.csv"',
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = requireAuth(await extractAuthContext(req));
    requireRole(ctx, ['admin']);

    // Reject oversized bodies before reading them (multipart overhead allowance: 64 KB).
    const declaredLength = Number(req.headers.get('content-length') || 0);
    if (declaredLength > CATALOG_IMPORT_LIMITS.maxFileBytes + 64 * 1024) {
      throw tooLarge();
    }

    let input: string | ParsedCatalogSheet;
    let dryRun = true;
    let autoApprove = false;

    const contentType = req.headers.get('content-type') || '';

    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const file = formData.get('file');
      if (!file || typeof file === 'string') {
        throw new ValidationError('A .csv or .xlsx file must be uploaded under the "file" field.');
      }
      if (file.size === 0) {
        throw new ValidationError('The uploaded file is empty.');
      }
      if (file.size > CATALOG_IMPORT_LIMITS.maxFileBytes) {
        throw tooLarge();
      }
      input = parseUpload(file.name || '', new Uint8Array(await file.arrayBuffer()));
      dryRun = formData.get('dryRun') !== 'false';
      autoApprove = formData.get('autoApprove') === 'true';
    } else {
      const body = await req.json();
      const csvContent: string = typeof body.csvContent === 'string' ? body.csvContent : '';
      if (Buffer.byteLength(csvContent, 'utf8') > CATALOG_IMPORT_LIMITS.maxFileBytes) {
        throw tooLarge();
      }
      input = csvContent;
      dryRun = body.dryRun === false ? false : true;
      autoApprove = Boolean(body.autoApprove);
    }

    if (typeof input === 'string' && input.trim().length === 0) {
      throw new ValidationError('CSV content cannot be empty.');
    }

    // Always validate server-side (the client's earlier preview is never trusted).
    const preview = await catalogImportService.previewImport(input, { checkDatabase: true });

    // Dry-run mode: return validation preview without writing
    if (dryRun) {
      return successResponse(preview, 200);
    }

    // Commit mode: requires 0 blocking errors
    if (preview.hasBlockingErrors || preview.invalidCount > 0) {
      throw new BusinessRuleError(
        'Cannot commit catalog import due to validation errors. Review the preview report and fix all issues before retrying.',
        preview
      );
    }

    const commitResult = await catalogImportService.commitImport(preview.validRows, {
      userId: ctx.userId,
      role: ctx.role,
      autoApprove,
    });

    return successResponse(
      {
        message: `Successfully imported ${commitResult.importedCount} textbooks into the catalog master.`,
        ...commitResult,
      },
      201
    );
  } catch (error) {
    return handleApiError(error);
  }
}
