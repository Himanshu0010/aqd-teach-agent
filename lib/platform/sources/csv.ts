// A small RFC 4180 CSV reader and the mail-example CSV format built on it (docs/platform/ARCHITECTURE.md, "Directory
// layout": sources/csv.ts). Pure: no database, no clock. The reader accepts quoted fields, doubled quotes, embedded
// newlines, CRLF, LF and a lone CR as record ends, and a leading byte order mark. It refuses a file that is too large
// or whose quotes never close, instead of guessing.

/** The largest CSV text, in bytes, that is read. */
export const CSV_MAX_BYTES = 10 * 1024 * 1024;
/** The longest single field, in characters. A runaway quoted field is an error, not a megabyte-long cell. */
export const CSV_MAX_FIELD_CHARS = 1_000_000;

/** The columns of an example file, in template order. */
export const CSV_COLUMNS = [
  "message_id", "thread_id", "date", "from", "to", "subject", "body", "outcome_action", "outcome_destination",
] as const;
export type CsvColumn = (typeof CSV_COLUMNS)[number];

/** Columns every file must have. The others may be left out. */
const REQUIRED_COLUMNS: readonly CsvColumn[] = ["date", "from", "subject", "body"];

/** A template an owner can download: the header and one example row. */
export const CSV_TEMPLATE = [
  CSV_COLUMNS.join(","),
  '<inv-1001@vendor.example.com>,<inv-1001@vendor.example.com>,2026-03-02T09:15:00Z,billing@vendor.example.com,finance-team@example.org,Invoice INV-1001,"Please find invoice INV-1001 attached.",forward,finance@example.com',
].join("\r\n") + "\r\n";

/** The file cannot be read as CSV at all (too large, quotes never close, wrong header). Individual bad rows are not this. */
export class CsvFormatError extends Error {
  override name = "CsvFormatError";
}

export type CsvRecord = {
  /** 1-based line on which the record starts, for messages the owner can act on. */
  line: number;
  fields: string[];
};

/**
 * Splits CSV text into records of fields. Blank lines are skipped, and a final line ending does not add a record.
 * Records may have different numbers of fields; callers decide what that means. A quote in the middle of an unquoted
 * field is kept literally; a quoted field must be followed by a comma or a line end.
 */
export function parseCsv(text: string): CsvRecord[] {
  if (Buffer.byteLength(text, "utf8") > CSV_MAX_BYTES) {
    throw new CsvFormatError(`The CSV is larger than ${CSV_MAX_BYTES / (1024 * 1024)} MiB.`);
  }
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let line = 1;
  let recordLine = 1;
  let position = 0;
  // `quoted` means the current field started with a quote; `atFieldStart` is true before its first character.
  let quoted = false;
  let atFieldStart = true;
  let sawContent = false;

  const endField = () => {
    fields.push(field);
    field = "";
    quoted = false;
    atFieldStart = true;
  };
  const endRecord = () => {
    endField();
    // A line with nothing on it parses as one empty field; it is not a record.
    if (!(fields.length === 1 && fields[0] === "" && !sawContent)) records.push({ line: recordLine, fields });
    fields = [];
    sawContent = false;
  };
  const append = (character: string) => {
    if (field.length >= CSV_MAX_FIELD_CHARS) throw new CsvFormatError(`A field starting on line ${recordLine} is longer than ${CSV_MAX_FIELD_CHARS} characters.`);
    field += character;
  };

  while (position < input.length) {
    const character = input[position]!;
    if (quoted) {
      if (character === '"') {
        if (input[position + 1] === '"') {
          append('"');
          position += 2;
          continue;
        }
        // The closing quote: only a comma, a line end, or the end of the file may follow.
        const next = input[position + 1];
        if (next !== undefined && next !== "," && next !== "\n" && next !== "\r") {
          throw new CsvFormatError(`Unexpected text after a closing quote on line ${line}.`);
        }
        quoted = false;
        position++;
        // Keep the field "open" (not at its start) so a following quote is not read as a new quoted field.
        atFieldStart = false;
        continue;
      }
      if (character === "\n") line++;
      append(character);
      position++;
      continue;
    }

    if (character === '"' && atFieldStart) {
      quoted = true;
      atFieldStart = false;
      sawContent = true;
      position++;
      continue;
    }
    if (character === ",") {
      sawContent = true;
      endField();
      position++;
      continue;
    }
    if (character === "\r" || character === "\n") {
      if (character === "\r" && input[position + 1] === "\n") position++;
      endRecord();
      line++;
      recordLine = line;
      position++;
      continue;
    }
    sawContent = true;
    atFieldStart = false;
    append(character);
    position++;
  }
  if (quoted) throw new CsvFormatError(`The quoted field starting on line ${recordLine} is never closed.`);
  if (field !== "" || fields.length > 0 || sawContent) endRecord();
  return records;
}

// ---------------------------------------------------------------------------------------------------------------
// The mail-example format

/** One data row, with every value trimmed except the body (only its line ends are normalized by the importer). */
export type CsvMailRow = {
  line: number;
  messageId: string;
  threadId: string;
  date: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  outcomeAction: string;
  outcomeDestination: string;
};

export type CsvMailRecord =
  | { ok: true; row: CsvMailRow }
  | { ok: false; line: number; problem: string };

/**
 * Reads an example file: validates the header (the names are matched ignoring case and surrounding spaces; unknown
 * columns are ignored, duplicates and missing required columns are errors) and returns one record per data row. A row
 * with the wrong number of fields is reported as a problem on that row and does not stop the others.
 */
export function parseMailCsv(text: string): CsvMailRecord[] {
  const records = parseCsv(text);
  const header = records[0];
  if (header === undefined) throw new CsvFormatError("The CSV is empty; it needs a header row.");

  const names = header.fields.map((name) => name.trim().toLowerCase());
  const known = new Set<string>(CSV_COLUMNS);
  const seen = new Set<string>();
  for (const name of names) {
    if (!known.has(name)) continue;
    if (seen.has(name)) throw new CsvFormatError(`The header has the column "${name}" more than once.`);
    seen.add(name);
  }
  const missing = REQUIRED_COLUMNS.filter((column) => !seen.has(column));
  if (missing.length > 0) {
    throw new CsvFormatError(`The header is missing required column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Expected: ${CSV_COLUMNS.join(", ")}.`);
  }
  const index = new Map<string, number>();
  names.forEach((name, position) => {
    if (known.has(name)) index.set(name, position);
  });

  return records.slice(1).map((record): CsvMailRecord => {
    if (record.fields.length !== names.length) {
      return { ok: false, line: record.line, problem: `Expected ${names.length} fields but found ${record.fields.length}.` };
    }
    const value = (column: CsvColumn) => {
      const position = index.get(column);
      return position === undefined ? "" : record.fields[position]!;
    };
    return {
      ok: true,
      row: {
        line: record.line,
        messageId: value("message_id").trim(),
        threadId: value("thread_id").trim(),
        date: value("date").trim(),
        from: value("from").trim(),
        to: value("to").trim(),
        subject: value("subject").trim(),
        body: value("body"),
        outcomeAction: value("outcome_action").trim(),
        outcomeDestination: value("outcome_destination").trim(),
      },
    };
  });
}
