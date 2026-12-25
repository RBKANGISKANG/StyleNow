/**
 * CSV for German spreadsheets — which is its own dialect.
 *
 * Excel in a German locale expects a semicolon separator (the comma is the
 * decimal sign there) and only recognises UTF-8 through a BOM; without both,
 * umlauts shred and every row lands in one column. Fields are quoted whenever
 * they carry the separator, quotes or newlines, per RFC 4180 quoting rules.
 * Money is written as "12,34" — the decimal comma, no currency sign; the
 * column header says EUR once.
 */

const SEP = ';';

function field(v: string): string {
  return /[";\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function toCsv(rows: string[][]): string {
  // BOM first — the difference between "ü" and "Ã¼" in Excel.
  return '\uFEFF' + rows.map((r) => r.map(field).join(SEP)).join('\r\n') + '\r\n';
}

/** cents → "12,34" (decimal comma, no sign, empty for zero-optional columns) */
export function eurDe(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

/** Minimal RFC-4180 CSV parser (quotes, commas, newlines in quotes; ; or , separator). */
export function parseCsv(text: string): Array<Record<string, string>> {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((c) => c.trim()));
  if (!head) return [];
  const keys = head.map((h) => h.trim().replace(/^﻿/, ''));
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}
