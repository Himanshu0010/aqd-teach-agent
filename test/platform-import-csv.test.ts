import assert from "node:assert/strict";
import { test } from "node:test";
import { CSV_COLUMNS, CSV_MAX_BYTES, CSV_MAX_FIELD_CHARS, CSV_TEMPLATE, CsvFormatError, parseCsv, parseMailCsv } from "../lib/platform/sources/csv";

const fields = (text: string) => parseCsv(text).map((record) => record.fields);

test("parseCsv reads plain records with LF and CRLF line ends", () => {
  assert.deepEqual(fields("a,b,c\n1,2,3\n"), [["a", "b", "c"], ["1", "2", "3"]]);
  assert.deepEqual(fields("a,b,c\r\n1,2,3\r\n"), [["a", "b", "c"], ["1", "2", "3"]]);
  assert.deepEqual(fields("a,b\r\n1,2"), [["a", "b"], ["1", "2"]], "a missing final line end is fine");
  assert.deepEqual(fields("a,b\r1,2\r"), [["a", "b"], ["1", "2"]], "a lone CR ends a record");
  assert.deepEqual(fields(""), []);
});

test("parseCsv handles quoted fields: commas, doubled quotes, embedded newlines, empty values", () => {
  assert.deepEqual(fields('"a,b",c\n'), [["a,b", "c"]]);
  assert.deepEqual(fields('"say ""hi""",x\n'), [['say "hi"', "x"]]);
  assert.deepEqual(fields('"line one\nline two",x\n'), [["line one\nline two", "x"]]);
  assert.deepEqual(fields('"line one\r\nline two",x\r\n'), [["line one\r\nline two", "x"]], "CRLF inside quotes is data");
  assert.deepEqual(fields('"",x,""\n'), [["", "x", ""]]);
  assert.deepEqual(fields('""""\n'), [['"']], "a field of one escaped quote");
  assert.deepEqual(fields(",,\n"), [["", "", ""]]);
  assert.deepEqual(fields("a,\n"), [["a", ""]]);
  assert.deepEqual(fields('x,"a""b"""\n'), [["x", 'a"b"']]);
});

test("parseCsv keeps a quote inside an unquoted field and strips a byte order mark", () => {
  assert.deepEqual(fields('5" pipe,x\n'), [['5" pipe', "x"]]);
  assert.deepEqual(fields("﻿a,b\n1,2\n"), [["a", "b"], ["1", "2"]]);
});

test("parseCsv skips blank lines and reports the line each record starts on", () => {
  const records = parseCsv('a,b\n\n"x\ny",2\n\r\nlast,row\n');
  assert.deepEqual(records.map((record) => record.fields), [["a", "b"], ["x\ny", "2"], ["last", "row"]]);
  assert.deepEqual(records.map((record) => record.line), [1, 3, 6]);
  assert.deepEqual(fields('""\n'), [[""]], "a quoted empty value is a record, a blank line is not");
});

test("parseCsv rejects quotes that never close, text after a closing quote, and runaway fields", () => {
  assert.throws(() => parseCsv('a,"never closed\nmore'), (error: unknown) => error instanceof CsvFormatError && /never closed/.test(error.message) && /line 1/.test(error.message));
  assert.throws(() => parseCsv('"ab"c,d\n'), (error: unknown) => error instanceof CsvFormatError && /after a closing quote on line 1/.test(error.message));
  assert.throws(() => parseCsv(`a,${"x".repeat(CSV_MAX_FIELD_CHARS + 1)}\n`), /longer than/);
});

test("parseCsv refuses text over the size cap before reading it", () => {
  assert.throws(() => parseCsv("a".repeat(CSV_MAX_BYTES + 1)), (error: unknown) => error instanceof CsvFormatError && /larger than 10 MiB/.test(error.message));
  assert.doesNotThrow(() => parseCsv(`a,${"b".repeat(1000)}\n`));
  // The cap counts bytes, not characters.
  assert.throws(() => parseCsv("é".repeat(CSV_MAX_BYTES / 2 + 1)), /larger than/);
});

test("parseCsv returns records of different widths as they are", () => {
  assert.deepEqual(fields("a,b,c\n1,2\n1,2,3,4\n"), [["a", "b", "c"], ["1", "2"], ["1", "2", "3", "4"]]);
});

// ---------------------------------------------------------------------------------------------------------------

const HEADER = CSV_COLUMNS.join(",");

test("CSV_TEMPLATE lists every column and its example row reads back", () => {
  assert.equal(CSV_TEMPLATE.split("\r\n")[0], "message_id,thread_id,date,from,to,subject,body,outcome_action,outcome_destination");
  const [record] = parseMailCsv(CSV_TEMPLATE);
  assert.ok(record?.ok);
  assert.equal(record.row.outcomeAction, "forward");
  assert.equal(record.row.outcomeDestination, "finance@example.com");
  assert.equal(record.row.line, 2);
});

test("parseMailCsv maps columns by name, ignoring case, spacing, order, and unknown columns", () => {
  const csv = ' Subject , FROM,date,body,extra_column\nHello,a@x.io,2026-01-02,"two\nlines",ignored\n';
  const [record] = parseMailCsv(csv);
  assert.ok(record?.ok);
  assert.deepEqual(
    { subject: record.row.subject, from: record.row.from, date: record.row.date, body: record.row.body, messageId: record.row.messageId, outcomeAction: record.row.outcomeAction },
    { subject: "Hello", from: "a@x.io", date: "2026-01-02", body: "two\nlines", messageId: "", outcomeAction: "" },
  );
});

test("parseMailCsv validates the header", () => {
  assert.throws(() => parseMailCsv(""), /needs a header row/);
  assert.throws(() => parseMailCsv("subject,body\nx,y\n"), (error: unknown) => error instanceof CsvFormatError && /missing required columns: date, from/.test(error.message));
  assert.throws(() => parseMailCsv("date,from,subject\n"), /missing required column: body/);
  assert.throws(() => parseMailCsv("date,from,subject,body,Subject\n"), /"subject" more than once/);
  assert.deepEqual(parseMailCsv("date,from,subject,body\n"), [], "a header alone is an empty file of rows, not an error");
});

test("parseMailCsv reports a row with the wrong number of fields without stopping the others", () => {
  const records = parseMailCsv(`${HEADER}\nm1,t1,2026-01-01,a@x.io,b@x.io,S,B,,\nshort,row\nm3,t3,2026-01-03,a@x.io,b@x.io,S3,B3,skip,\n`);
  assert.equal(records.length, 3);
  assert.ok(records[0]!.ok);
  assert.deepEqual(records[1], { ok: false, line: 3, problem: "Expected 9 fields but found 2." });
  assert.ok(records[2]!.ok && records[2].row.outcomeAction === "skip");
});

test("parseMailCsv trims values but keeps the body as written", () => {
  const [record] = parseMailCsv(`${HEADER}\n m1 , t1 , 2026-01-01 , a@x.io , b@x.io , S ,"  indented\n body  ",forward, c@x.io \n`);
  assert.ok(record?.ok);
  assert.equal(record.row.messageId, "m1");
  assert.equal(record.row.subject, "S");
  assert.equal(record.row.body, "  indented\n body  ");
  assert.equal(record.row.outcomeDestination, "c@x.io");
});
