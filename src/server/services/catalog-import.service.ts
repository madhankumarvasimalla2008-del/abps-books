import { db } from '@/db';
import { products, categories } from '@/db/schema';
import { eq, inArray, isNull, and, sql } from 'drizzle-orm';
import {
  parseCsvContent,
  canonicalizeRow,
  validateIsbn,
  normalizeGrade,
  normalizeSubject,
  SUPPORTED_PRODUCT_STATUSES,
  CATALOG_IMPORT_LIMITS,
  ParsedCatalogSheet,
  validateCatalogHeaders,
  parseStrictDecimal,
  parseStrictInteger,
  parseStrictBoolean,
  isSafeCoverImageReference,
  SPREADSHEET_ERROR_VALUE,
  ValidatedCatalogItem,
  CatalogRowValidationError,
  CatalogImportPreviewResult,
} from '../validation/catalog-import';
import { ConflictError, ForbiddenError, ValidationError } from '../errors';

export class CatalogImportService {
  /**
   * Performs validation and generates a dry-run preview report without writing to the database.
   * Requirement 2: Validates required fields, ISBN, prices, duplicates, categories, images, discounts.
   * Requirement 3: Dry-run preview of valid and invalid rows with reasons before write.
   * Requirement 4: Distinguishes from synthetic demo products and rejects synthetic fixtures.
   * Requirement 5: Prevents silent overwriting of existing production products and zero inventory mutation.
   * Requirement 6: Enforces review/approval requirements.
   */
  async previewImport(
    input: string | ParsedCatalogSheet,
    options: { checkDatabase?: boolean } = { checkDatabase: true }
  ): Promise<CatalogImportPreviewResult> {
    const sheet: ParsedCatalogSheet = typeof input === 'string' ? { ...parseCsvContent(input), format: 'csv' } : input;
    const { rows } = sheet;

    if (rows.length > CATALOG_IMPORT_LIMITS.maxRows) {
      throw new ValidationError(
        `The file contains ${rows.length} data rows; the maximum per import is ${CATALOG_IMPORT_LIMITS.maxRows}. Split it into smaller files.`
      );
    }

    const headerCheck = validateCatalogHeaders(sheet.headers);
    const duplicates = { skuInFile: 0, skuInCatalog: 0, isbnInFile: 0, isbnInCatalog: 0 };
    if (headerCheck.errors.length > 0) {
      return {
        dryRun: true,
        sourceFormat: sheet.format,
        fileErrors: headerCheck.errors,
        fileWarnings: headerCheck.warnings,
        duplicates,
        totalRows: rows.length,
        validCount: 0,
        invalidCount: 0,
        warningCount: 0,
        hasBlockingErrors: true,
        categoriesReferenced: [],
        publishers: [],
        gradeLevels: [],
        validRows: [],
        invalidRows: [],
      };
    }

    const validRows: ValidatedCatalogItem[] = [];
    const invalidRows: CatalogRowValidationError[] = [];
    const categoriesReferencedSet = new Set<string>();
    const publishersSet = new Set<string>();
    const gradeLevelsSet = new Set<string>();

    const seenSkusInBatch = new Map<string, number>(); // sku -> first rowNumber
    const seenIsbnsInBatch = new Map<string, number>(); // isbn -> first rowNumber

    // Pre-load categories from DB if checkDatabase is enabled
    const dbCategories = new Map<string, { id: string; name: string; slug: string }>();
    if (options.checkDatabase) {
      try {
        const activeCategories = await db
          .select({
            id: categories.id,
            name: categories.name,
            slug: categories.slug,
          })
          .from(categories)
          .where(eq(categories.isActive, true));

        for (const cat of activeCategories) {
          dbCategories.set(cat.id.toLowerCase(), cat);
          dbCategories.set(cat.name.toLowerCase(), cat);
          dbCategories.set(cat.slug.toLowerCase(), cat);
        }
      } catch {
        // Never validate against placeholder categories when the real catalogue is unavailable.
        throw new ValidationError('Unable to load catalogue categories for validation. Please try again.');
      }
    }

    // Offline validation only (checkDatabase: false, used by tests/tools): standard institutional categories.
    if (!options.checkDatabase) {
      const standardCategories = [
        { id: 'a0000000-0000-4000-a000-000000000001', name: 'Textbooks', slug: 'textbooks' },
        { id: 'a0000000-0000-4000-a000-000000000002', name: 'Reference Books', slug: 'reference-books' },
        { id: 'a0000000-0000-4000-a000-000000000003', name: 'Workbooks', slug: 'workbooks' },
        { id: 'a0000000-0000-4000-a000-000000000004', name: 'Supplementary Readers', slug: 'supplementary-readers' },
        { id: 'a0000000-0000-4000-a000-000000000005', name: 'Lab Manuals', slug: 'lab-manuals' },
        { id: 'a0000000-0000-4000-a000-000000000006', name: 'Teacher Resources', slug: 'teacher-resources' },
      ];
      for (const cat of standardCategories) {
        dbCategories.set(cat.id.toLowerCase(), cat);
        dbCategories.set(cat.name.toLowerCase(), cat);
        dbCategories.set(cat.slug.toLowerCase(), cat);
      }
    }

    // Extract all batch SKUs to check against database for duplicates (Requirement 5)
    const batchSkus = rows
      .map((r) => canonicalizeRow(r).sku?.toUpperCase().trim())
      .filter((s): s is string => Boolean(s));

    // Case-insensitive, and including archived (soft-deleted) products: SKUs are unique forever.
    const existingDbProductsMap = new Map<string, { id: string; title: string; sku: string; deletedAt: string | null }>();
    if (options.checkDatabase && batchSkus.length > 0) {
      try {
        const found = await db
          .select({
            id: products.id,
            title: products.title,
            sku: products.sku,
            deletedAt: products.deletedAt,
          })
          .from(products)
          .where(inArray(sql`upper(${products.sku})`, batchSkus));

        for (const item of found) {
          existingDbProductsMap.set(item.sku.toUpperCase(), item);
        }
      } catch {
        throw new ValidationError('Unable to check existing catalogue SKUs. Please try again.');
      }
    }

    // Existing products sharing an ISBN (compared without hyphens/spaces) — reported, never overwritten.
    const batchIsbns = Array.from(
      new Set(
        rows
          .map((r) => canonicalizeRow(r).isbn)
          .filter((v): v is string => Boolean(v))
          .map((v) => v.replace(/[-\s]/g, '').toUpperCase())
      )
    );
    const existingIsbnMap = new Map<string, { id: string; sku: string; title: string }>();
    if (options.checkDatabase && batchIsbns.length > 0) {
      const normalizedIsbn = sql<string>`upper(regexp_replace(${products.isbn}, '[-[:space:]]', '', 'g'))`;
      try {
        const found = await db
          .select({ id: products.id, sku: products.sku, title: products.title, isbn: normalizedIsbn })
          .from(products)
          .where(and(inArray(normalizedIsbn, batchIsbns), isNull(products.deletedAt)));
        for (const item of found) existingIsbnMap.set(item.isbn, item);
      } catch {
        throw new ValidationError('Unable to check existing catalogue ISBNs. Please try again.');
      }
    }

    // Process row by row (line index starts at 2 because row 1 is header)
    for (let index = 0; index < rows.length; index++) {
      const rowNumber = sheet.rowNumbers?.[index] ?? index + 2;
      const rawRow = rows[index];
      const row = canonicalizeRow(rawRow);
      const rowErrors: string[] = [];
      const rowWarnings: string[] = [];

      // 0. Spreadsheet error values (#REF!, #N/A, ...) are never imported as data
      for (const [column, value] of Object.entries(rawRow)) {
        if (SPREADSHEET_ERROR_VALUE.test(value.trim())) {
          rowErrors.push(`Column "${column}" contains the spreadsheet error value ${value.trim()}. Fix the formula or enter the value directly.`);
        }
      }

      // 1. Required string fields checks
      const title = row.title;
      if (!title) {
        rowErrors.push('Missing required field: Title');
      } else if (title.length > 255) {
        rowErrors.push('Title exceeds maximum length of 255 characters');
      }

      const publisher = row.publisher;
      if (!publisher) {
        rowErrors.push('Missing required field: Publisher');
      } else if (publisher.length > 150) {
        rowErrors.push('Publisher exceeds maximum length of 150 characters');
      } else {
        publishersSet.add(publisher);
      }

      const author = row.author;
      if (!author) {
        rowErrors.push('Missing required field: Author');
      } else if (author.length > 200) {
        rowErrors.push('Author exceeds maximum length of 200 characters');
      }

      const edition = row.edition;
      if (!edition) {
        rowErrors.push('Missing required field: Edition (e.g., "2026 Revised")');
      } else if (edition.length > 50) {
        rowErrors.push('Edition exceeds maximum length of 50 characters');
      }

      const academicYear = row.academicYear;
      if (!academicYear) {
        rowErrors.push('Missing required field: Academic Year (e.g., "2026-27")');
      } else if (academicYear.length > 20) {
        rowErrors.push('Academic year exceeds maximum length of 20 characters');
      } else if (!/^\d{4}\s*[-–/]\s*(\d{2}|\d{4})$/.test(academicYear)) {
        rowWarnings.push(`Academic year '${academicYear}' is not in the usual "2026-27" format. Please verify.`);
      }

      const language = row.language || 'English';
      if (language.length > 50) {
        rowErrors.push('Language exceeds maximum length of 50 characters');
      }

      // 2. SKU and Duplicate Identifiers (Requirement 2 & 5)
      const rawSku = row.sku?.toUpperCase().trim();
      if (!rawSku) {
        rowErrors.push('Missing required field: SKU');
      } else {
        if (rawSku.length > 50) {
          rowErrors.push('SKU exceeds maximum length of 50 characters');
        }

        // Requirement 4: Distinguishable from synthetic demo products
        if (
          rawSku.startsWith('STG-') ||
          rawSku.startsWith('MOCK-') ||
          rawSku.startsWith('SYNTH-') ||
          rawSku.startsWith('TEST-')
        ) {
          rowErrors.push(
            `SKU '${rawSku}' uses a synthetic staging prefix. Real catalog imports must use authentic client SKUs.`
          );
        }

        // Duplicate SKU within current upload batch
        if (seenSkusInBatch.has(rawSku)) {
          duplicates.skuInFile++;
          const prevRow = seenSkusInBatch.get(rawSku);
          rowErrors.push(
            `Duplicate SKU '${rawSku}' detected within file (first defined on row ${prevRow}). Each textbook must have a unique SKU.`
          );
        } else {
          seenSkusInBatch.set(rawSku, rowNumber);
        }

        // Duplicate SKU against existing production catalog (Requirement 5: Never overwrite silently)
        if (existingDbProductsMap.has(rawSku)) {
          duplicates.skuInCatalog++;
          const existing = existingDbProductsMap.get(rawSku)!;
          rowErrors.push(
            `SKU '${rawSku}' already exists in production catalog${existing.deletedAt ? ' (archived product)' : ''} (Product ID: ${existing.id}, "${existing.title}"). Overwriting existing catalog products is strictly prohibited.`
          );
        }
      }

      // 3. ISBN Validation (Requirement 2)
      const rawIsbn = row.isbn;
      if (!rawIsbn) {
        rowErrors.push('Missing required field: ISBN');
      } else {
        const isbnRes = validateIsbn(rawIsbn, { strictChecksum: true });
        if (!isbnRes.valid) {
          rowErrors.push(`Invalid ISBN: ${isbnRes.error}`);
        } else {
          if (isbnRes.warning) {
            rowWarnings.push(isbnRes.warning);
          }
          const cleanIsbn = isbnRes.cleanIsbn;
          const existingIsbn = existingIsbnMap.get(cleanIsbn);
          if (existingIsbn) {
            duplicates.isbnInCatalog++;
            rowWarnings.push(
              `ISBN '${rawIsbn}' is already used by catalogue product "${existingIsbn.title}" (SKU ${existingIsbn.sku}). Confirm this is a different title or edition.`
            );
          }
          if (seenIsbnsInBatch.has(cleanIsbn)) {
            duplicates.isbnInFile++;
            const prevRow = seenIsbnsInBatch.get(cleanIsbn);
            rowWarnings.push(
              `ISBN '${rawIsbn}' is duplicated in row ${prevRow}. Confirm if multiple SKUs share this ISBN.`
            );
          } else {
            seenIsbnsInBatch.set(cleanIsbn, rowNumber);
          }
        }
      }

      // 4. Category Validation (Requirement 2)
      const rawCategory = row.category;
      let matchedCategoryId = '';
      let matchedCategoryName = '';
      if (!rawCategory) {
        rowErrors.push('Missing required field: Category');
      } else {
        const catMatch = dbCategories.get(rawCategory.toLowerCase());
        if (catMatch) {
          matchedCategoryId = catMatch.id;
          matchedCategoryName = catMatch.name;
          categoriesReferencedSet.add(catMatch.name);
        } else {
          rowErrors.push(
            `Category '${rawCategory}' does not match any active category. Supported categories: Textbooks, Reference Books, Workbooks, Supplementary Readers, Lab Manuals, Teacher Resources.`
          );
        }
      }

      // 5. Grade Level & Subject Validation (Requirement 2)
      const rawGrade = row.grade;
      let normalizedGrade = null;
      if (!rawGrade) {
        rowErrors.push('Missing required field: Grade');
      } else {
        normalizedGrade = normalizeGrade(rawGrade);
        if (!normalizedGrade) {
          rowErrors.push(
            `Grade '${rawGrade}' is not recognized. Expected format: "Class 1" through "Class 10", "Class 11 - Science/Commerce/Humanities", "Class 12 - Science/Commerce/Humanities", or "Pre-Primary".`
          );
        } else {
          gradeLevelsSet.add(normalizedGrade);
        }
      }

      const rawSubject = row.subject;
      let normalizedSubject = null;
      if (!rawSubject) {
        rowErrors.push('Missing required field: Subject');
      } else {
        normalizedSubject = normalizeSubject(rawSubject);
        if (!normalizedSubject) {
          rowErrors.push(
            `Subject '${rawSubject}' is not recognized. Expected recognized curriculum subjects (e.g., Mathematics, Science, English, Hindi, Physics, Chemistry, Biology, Accountancy, Economics, Computer Science / AI).`
          );
        }
      }

      // 6. Numeric Prices & Pricing Consistency (Requirement 2)
      const rawMrp = row.mrp;
      const rawSellingPrice = row.sellingPrice;
      let numMrp = NaN;
      let numSellingPrice = NaN;

      if (!rawMrp) {
        rowErrors.push('Missing required field: MRP (Maximum Retail Price)');
      } else {
        numMrp = parseStrictDecimal(rawMrp) ?? NaN;
        if (isNaN(numMrp) || numMrp > 99999999.99) {
          rowErrors.push(`Invalid MRP '${rawMrp}': Must be a valid non-negative number with at most 2 decimal places`);
        }
      }

      if (!rawSellingPrice) {
        rowErrors.push('Missing required field: Selling Price');
      } else {
        numSellingPrice = parseStrictDecimal(rawSellingPrice) ?? NaN;
        if (isNaN(numSellingPrice) || numSellingPrice > 99999999.99) {
          rowErrors.push(`Invalid Selling Price '${rawSellingPrice}': Must be a valid non-negative number with at most 2 decimal places`);
        }
      }

      if (!isNaN(numMrp) && !isNaN(numSellingPrice)) {
        if (numSellingPrice > numMrp) {
          rowErrors.push(
            `Pricing inconsistency: Selling price (₹${numSellingPrice.toFixed(
              2
            )}) cannot exceed MRP (₹${numMrp.toFixed(2)})`
          );
        }
      }

      // 7. Bulk Discount & Quantity Consistency (Requirement 2)
      let numBulkDiscount = 0;
      if (row.bulkDiscountPercent) {
        numBulkDiscount = parseStrictDecimal(row.bulkDiscountPercent.replace(/%\s*$/, '')) ?? NaN;
        if (isNaN(numBulkDiscount) || numBulkDiscount > 100) {
          rowErrors.push(
            `Invalid bulk discount '${row.bulkDiscountPercent}': Must be a percentage between 0% and 100%`
          );
        }
      }

      let numBulkThreshold = 0;
      if (row.bulkThreshold) {
        numBulkThreshold = parseStrictInteger(row.bulkThreshold) ?? NaN;
        if (isNaN(numBulkThreshold)) {
          rowErrors.push(
            `Invalid bulk threshold '${row.bulkThreshold}': Must be a non-negative integer quantity`
          );
        }
      }

      if (numBulkDiscount > 0 && !(numBulkThreshold > 0)) {
        rowErrors.push(
          `Discount tier inconsistency: A bulk discount of ${numBulkDiscount}% was specified, but bulkThreshold is 0 or missing. Please specify the minimum qualifying quantity.`
        );
      }
      if (numBulkThreshold > 0 && numBulkDiscount === 0) {
        rowWarnings.push(
          `Bulk threshold of ${numBulkThreshold} copies defined with 0% discount. No pricing discount will be applied.`
        );
      }

      // 8. Image Reference Validation (Requirement 2)
      const coverImageUrl = row.coverImageUrl || '';
      if (coverImageUrl) {
        if (!isSafeCoverImageReference(coverImageUrl)) {
          rowErrors.push(
            `Invalid cover image reference '${coverImageUrl}': Must be a valid absolute URL (http:// or https://) or an application asset path starting with '/' (e.g. '/images/books/math10.jpg')`
          );
        }
      }

      // 9. Synthetic Demo Markers Check (Requirement 4)
      const description = row.description || '';
      if (description.includes('[STAGING FIXTURE]') || description.includes('[MOCK]')) {
        rowErrors.push(
          'Description contains synthetic fixture markers ("[STAGING FIXTURE]"). Real catalog products must contain genuine synopsis text.'
        );
      }
      if (title && (title.startsWith('Synthetic ') || title.startsWith('Demo ') || title.includes('[STAGING FIXTURE]'))) {
        rowErrors.push(
          `Title '${title}' appears to be a synthetic demo placeholder. Real catalog products must contain authentic textbook titles.`
        );
      }

      // 10. Optional Numeric Fields (Pages, Weight)
      let pages: number | null = null;
      if (row.pages) {
        const p = parseStrictInteger(row.pages) ?? NaN;
        if (isNaN(p) || p <= 0) {
          rowErrors.push(`Pages '${row.pages}' must be a positive integer`);
        } else {
          pages = p;
        }
      }

      let weightGrams = 300;
      if (row.weightGrams) {
        const w = parseStrictInteger(row.weightGrams) ?? NaN;
        if (isNaN(w) || w <= 0) {
          rowErrors.push(`Weight in grams '${row.weightGrams}' must be a positive integer`);
        } else {
          weightGrams = w;
        }
      }

      // 11. Status and Approval (Requirement 6: Never publish unless reviewed & approved)
      const rawStatus = (row.status?.toLowerCase() || 'in_stock') as ValidatedCatalogItem['status'];
      if (!(SUPPORTED_PRODUCT_STATUSES as readonly string[]).includes(rawStatus)) {
        rowErrors.push(
          `Status '${row.status}' is invalid. Supported statuses: ${SUPPORTED_PRODUCT_STATUSES.join(', ')}`
        );
      }

      // Requirement 6: Newly imported products default to unapproved (isAbpsApproved: false)
      // unless all required business fields are present AND explicitly flagged.
      const isFeatured = parseStrictBoolean(row.isFeatured);
      if (isFeatured === null) {
        rowErrors.push(`Featured value '${row.isFeatured}' is invalid. Use true/false, yes/no or 1/0.`);
      }
      const approvedFlag = parseStrictBoolean(row.isAbpsApproved);
      if (approvedFlag === null) {
        rowErrors.push(`Approved value '${row.isAbpsApproved}' is invalid. Use true/false, yes/no or 1/0.`);
      }

      let isAbpsApproved = false;
      if (approvedFlag === true) {
        // Explicit approval requested in file
        if (rowErrors.length === 0) {
          isAbpsApproved = true;
        } else {
          rowWarnings.push('Product approval withheld due to validation errors.');
        }
      } else {
        rowWarnings.push('Imported as pending review (isAbpsApproved: false). Requires admin approval before curriculum publishing.');
      }

      // Compile row results
      if (rowErrors.length > 0) {
        invalidRows.push({
          rowNumber,
          sku: rawSku || undefined,
          title: title || undefined,
          errors: rowErrors,
          raw: rawRow,
        });
      } else {
        validRows.push({
          rowNumber,
          title: title!,
          isbn: row.isbn!,
          sku: rawSku!,
          category: rawCategory!,
          categoryId: matchedCategoryId,
          categoryName: matchedCategoryName,
          publisher: publisher!,
          author: author!,
          edition: edition!,
          academicYear: academicYear!,
          grade: normalizedGrade!,
          subject: normalizedSubject!,
          description: description,
          coverImageUrl: coverImageUrl || null,
          language,
          pages,
          weightGrams,
          mrp: numMrp,
          sellingPrice: numSellingPrice,
          bulkDiscountPercent: numBulkDiscount,
          bulkThreshold: numBulkThreshold,
          isFeatured: isFeatured === true,
          isAbpsApproved,
          status: rawStatus,
          warnings: rowWarnings,
        });
      }
    }

    const totalRows = rows.length;
    const validCount = validRows.length;
    const invalidCount = invalidRows.length;
    const warningCount = validRows.reduce((acc, r) => acc + r.warnings.length, 0);

    return {
      dryRun: true,
      sourceFormat: sheet.format,
      fileErrors: [],
      fileWarnings: headerCheck.warnings,
      duplicates,
      totalRows,
      validCount,
      invalidCount,
      warningCount,
      hasBlockingErrors: invalidCount > 0,
      categoriesReferenced: Array.from(categoriesReferencedSet).sort(),
      publishers: Array.from(publishersSet).sort(),
      gradeLevels: Array.from(gradeLevelsSet).sort(),
      validRows,
      invalidRows,
    };
  }

  /**
   * Commits validated catalog rows into the production database.
   * Invariants enforced:
   * 1. Requires administrative authorization.
   * 2. Zero inventory mutation (Requirement 5).
   * 3. Zero silent overwrite: Re-verifies no duplicate SKUs exist before writing (Requirement 5).
   * 4. Requirement 6: Unapproved products remain unapproved until explicit review.
   */
  async commitImport(
    validRows: ValidatedCatalogItem[],
    context: { userId: string; role: string; autoApprove?: boolean }
  ): Promise<{
    importedCount: number;
    approvedCount: number;
    pendingReviewCount: number;
    products: Array<{ id: string; sku: string; title: string; isAbpsApproved: boolean }>;
  }> {
    if (!context || context.role !== 'admin') {
      throw new ForbiddenError('Administrative authorization required to commit catalog import.');
    }

    if (validRows.length === 0) {
      throw new ValidationError('No valid product rows provided for import.');
    }

    for (const item of validRows) {
      if (!item.categoryId) {
        throw new ValidationError(`Category ID missing for SKU '${item.sku}'`);
      }
    }

    // One transaction: either every row is created or none is (no partial imports).
    // Only `products` is written — inventory is never touched by catalogue import.
    let createdList: Array<{ id: string; sku: string; title: string; isAbpsApproved: boolean }>;
    try {
      createdList = await db.transaction(async (tx) => {
        // Re-check SKU collisions inside the transaction (never overwrite existing products).
        const skusToImport = validRows.map((r) => r.sku);
        const existingCollisions = await tx
          .select({ sku: products.sku })
          .from(products)
          .where(inArray(sql`upper(${products.sku})`, skusToImport.map((s) => s.toUpperCase())));

        if (existingCollisions.length > 0) {
          const collidingSkus = existingCollisions.map((c) => c.sku).join(', ');
          throw new ConflictError(
            `Import aborted: The following SKUs already exist in the catalog master: [${collidingSkus}]. Silent overwriting is prohibited.`
          );
        }

        return await tx
          .insert(products)
          .values(
            validRows.map((item) => ({
              title: item.title,
              isbn: item.isbn,
              sku: item.sku,
              categoryId: item.categoryId!,
              publisher: item.publisher,
              author: item.author,
              edition: item.edition,
              academicYear: item.academicYear,
              grade: item.grade,
              subject: item.subject,
              description: item.description || null,
              coverImageUrl: item.coverImageUrl || null,
              language: item.language,
              pages: item.pages,
              weightGrams: item.weightGrams,
              mrp: item.mrp.toFixed(2),
              sellingPrice: item.sellingPrice.toFixed(2),
              bulkDiscountPercent: item.bulkDiscountPercent.toFixed(2),
              bulkThreshold: item.bulkThreshold,
              isFeatured: item.isFeatured,
              // Explicit admin sign-off approves every row; otherwise the per-row (fully validated) flag.
              isAbpsApproved: context.autoApprove ? true : item.isAbpsApproved,
              status: item.status,
            }))
          )
          .returning({
            id: products.id,
            sku: products.sku,
            title: products.title,
            isAbpsApproved: products.isAbpsApproved,
          });
      });
    } catch (err) {
      // A concurrent import created one of these SKUs between the check and the insert.
      if ((err as { code?: string })?.code === '23505' || (err as { cause?: { code?: string } })?.cause?.code === '23505') {
        throw new ConflictError('Import aborted: one or more SKUs were created by another import in the meantime. Run the preview again.');
      }
      throw err;
    }

    const approvedCount = createdList.filter((p) => p.isAbpsApproved).length;
    return {
      importedCount: createdList.length,
      approvedCount,
      pendingReviewCount: createdList.length - approvedCount,
      products: createdList,
    };
  }
}

export const catalogImportService = new CatalogImportService();
