import z from 'zod';
import { t } from '#/data/i18n';

const CsvRowSchema = z.object({
  Group: z.string(),
  Title: z.string().min(1),
  Username: z.string(),
  Password: z.string(),
  URL: z.string(),
  Notes: z.string(),
  TOTP: z.string(),
  Icon: z.string(),
  'Last Modified': z
    .string()
    .regex(/^\d+$/)
    .refine((value) => Number.isSafeInteger(Number(value))),
  Created: z.string(),
  Tags: z.string()
});

const CsvSchema = z.array(CsvRowSchema).min(1);

type ExportEntry = {
  title: string;
  url: string;
  username: string;
  modified: number;
  password: string;
  tags: string;
  notes: string;
};

const HEADERS = [
  'Group',
  'Title',
  'Username',
  'Password',
  'URL',
  'Notes',
  'TOTP',
  'Icon',
  'Last Modified',
  'Created',
  'Tags'
];

function escapeCsv(value: unknown): string {
  const str = String(value ?? '');
  return `"${str.replace(/"/g, '""')}"`;
}

function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];

    if (inQuotes) {
      if (char === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ',') {
        row.push(field);
        field = '';
      } else if (char === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (char !== '\r') {
        field += char;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function jsonToCsv(json: { exports: ExportEntry[] }): string {
  const rows = json.exports.map((entry) => [
    'Root',
    entry.title,
    entry.username,
    entry.password,
    entry.url,
    entry.notes,
    '',
    '',
    entry.modified,
    '',
    entry.tags
  ]);

  return [HEADERS, ...rows]
    .map((row) => row.map(escapeCsv).join(','))
    .join('\r\n');
}

function csvToJson(csv: string): {
  exports: ExportEntry[];
} {
  if (!csv.trim()) throw new Error(t('import_errors.emptyCsv'));

  const rows = parseCsv(csv);

  if (rows.length < 2) throw new Error(t('import_errors.csvNoData'));

  const headers = rows[0]!.map((h) => h.trim());

  const duplicateHeaders = headers.filter(
    (header, index) => headers.indexOf(header) !== index
  );

  if (duplicateHeaders.length > 0)
    throw new Error(t('import_errors.duplicatedColumns'));

  const missingHeaders = HEADERS.filter((header) => !headers.includes(header));

  if (missingHeaders.length > 0)
    throw new Error(
      `${t('import_errors.missingColumns')}: ${missingHeaders.join(', ')}`
    );

  const records = rows
    .slice(1)
    .filter((row) => row.some((value) => value !== ''))
    .map((row, index) => {
      if (row.length !== headers.length)
        throw new Error(`${t('import_errors.missingColumnsRow')} ${index + 2}`);

      return Object.fromEntries(
        headers.map((header, i) => [header, row[i] ?? ''])
      );
    });

  const result = CsvSchema.safeParse(records);

  if (!result.success) throw new Error(z.prettifyError(result.error));

  return {
    exports: result.data.map((row) => ({
      title: row.Title,
      username: row.Username,
      password: row.Password,
      url: row.URL,
      notes: row.Notes,
      modified: Number(row['Last Modified']),
      tags: row.Tags
    }))
  };
}

export { csvToJson, jsonToCsv };
