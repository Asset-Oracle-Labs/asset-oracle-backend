/** Pure: rows as CSV (RFC 4180 quoting), header first, safe to open in a spreadsheet. */
export function toCsv(columns: readonly string[], rows: ReadonlyArray<Record<string, unknown>>): string {
  const cell = (value: unknown) => {
    let text = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    // A cell starting with = + @ (or - not followed by a digit) could run as a formula in a spreadsheet.
    if (/^[=+@\t]/.test(text) || /^-[^0-9.]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(","), ...rows.map((row) => columns.map((column) => cell(row[column])).join(","))].join("\r\n") + "\r\n";
}
