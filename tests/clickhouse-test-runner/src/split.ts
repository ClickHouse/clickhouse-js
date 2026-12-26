// Split a multi-query script into statements, as clickhouse-client does (see
// ClientBase::executeMultiQuery and TestHint.cpp of ClickHouse/ClickHouse).
// Ported from the harness of clickhouse-connect (clickhouse_test_runner/split.py).

import {
  bareWord,
  depthChange,
  isSignificant,
  lex,
  type Token,
} from "./lexer.js";
import { parseTestHint, type TestHint } from "./test-hint.js";

export interface Statement {
  /**
   * The text to send to the server: from the first non-whitespace character
   * (leading comments included) to the end of the statement, with its `;`.
   * clickhouse-client sends the `;`, and tests that read `system.query_log`
   * see it.
   */
  sql: string;
  /**
   * `sql` plus the same-line comment after the `;`. The test hints are read
   * from this text, and `echo` prints it.
   */
  full: string;
  hint: TestHint;
  /** Whether the statement is printed before its result (the echo hints). */
  echo: boolean;
}

/**
 * The length of the leading `-- Tags: ...` line and the `--` comment lines
 * right after it (`getTestTagsLength` of clickhouse-client). That header is not
 * part of a statement.
 */
export function testTagsLength(text: string): number {
  let pos = 0;
  let first = true;
  const n = text.length;
  for (;;) {
    const lineStart = pos;
    while (pos < n && (text.charAt(pos) === " " || text.charAt(pos) === "\t")) {
      pos++;
    }
    if (!text.startsWith("--", pos)) return lineStart;
    pos += 2;
    if (first) {
      while (
        pos < n &&
        (text.charAt(pos) === " " || text.charAt(pos) === "\t")
      ) {
        pos++;
      }
      if (!text.startsWith("Tags:", pos)) return 0;
      pos += "Tags:".length;
      first = false;
    }
    let eol = -1;
    for (let k = pos; k < n; k++) {
      const c = text.charAt(k);
      if (c === "\r" || c === "\n") {
        eol = k;
        break;
      }
    }
    if (eol < 0) return n;
    let eolLen = 1;
    const next = text.charAt(eol + 1);
    if (
      eol + 1 < n &&
      (next === "\r" || next === "\n") &&
      next !== text.charAt(eol)
    ) {
      eolLen = 2;
    }
    pos = eol + eolLen;
  }
}

/**
 * SQL words that can follow a column or an alias named `format`, as in
 * `INSERT INTO t SELECT format FROM s`. No format has such a name, so after
 * FORMAT they show an identifier, not the FORMAT clause.
 */
const CLAUSE_KEYWORDS = new Set(
  (
    "FROM WHERE PREWHERE AS AND OR NOT IN IS LIKE ILIKE BETWEEN GROUP ORDER LIMIT OFFSET " +
    "HAVING QUALIFY WINDOW UNION EXCEPT INTERSECT JOIN INNER LEFT RIGHT FULL CROSS ARRAY " +
    "ON USING SETTINGS INTO ASC DESC ASCENDING DESCENDING NULLS COLLATE WITH THEN ELSE END WHEN OVER GLOBAL " +
    "DIV MOD REGEXP FINAL SAMPLE FILL TIES BY"
  ).split(" "),
);

export function isClauseKeyword(word: string): boolean {
  return CLAUSE_KEYWORDS.has(word.toUpperCase());
}

/**
 * The offset of the inline data when the FORMAT keyword at `tokens[i]` starts
 * the inline data of an INSERT statement, else -1. The Values format is
 * excluded: its data ends at `;`, as a query does.
 */
function insertDataStart(text: string, tokens: Token[], i: number): number {
  let j = i + 1;
  while (j < tokens.length && !isSignificant(tokens[j]!)) j++;
  const name = tokens[j];
  const word = bareWord(text, name);
  if (name === undefined || word === "" || word === "VALUES") return -1;
  return CLAUSE_KEYWORDS.has(word) ? -1 : name.end;
}

/**
 * The end of the statement that starts at `tokens[first]`: the offset of its
 * `;`, of the empty line that ends its inline data, or of the end of the text.
 */
function statementEnd(text: string, tokens: Token[], first: number): number {
  let depth = 0;
  let keyword: string | undefined;
  // After a SELECT, the FORMAT clause comes at the end of the SELECT, so after
  // its top-level FROM: `INSERT INTO t SELECT * FROM input('x UInt8') FORMAT
  // TSV`. Before that FROM, `format` is in the select list.
  let inSelectList = false;
  for (let i = first; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "Semicolon" && depth <= 0) return t.begin;
    depth += depthChange(t);
    const word = bareWord(text, t);
    if (isSignificant(t) && t.type !== "OpeningRoundBracket") keyword ??= word;
    if (depth > 0) continue;
    if (word === "SELECT") inSelectList = true;
    else if (word === "FROM") inSelectList = false;
    else if (word === "FORMAT" && keyword === "INSERT" && !inSelectList) {
      const dataStart = insertDataStart(text, tokens, i);
      if (dataStart >= 0) {
        // The inline data ends at an empty line.
        const k = text.indexOf("\n\n", dataStart);
        return k >= 0 ? k : text.length;
      }
    }
  }
  return text.length;
}

function trimEndSpace(s: string): string {
  let e = s.length;
  while (e > 0 && " \t\r\n".includes(s.charAt(e - 1))) e--;
  return s.slice(0, e);
}

/**
 * Split a script into statements, as clickhouse-client does:
 * - The `-- Tags:` header is not part of a statement.
 * - A statement ends at a top-level `;`. A comment on the same line after the
 *   `;` belongs to that statement; the test hints are there.
 * - The inline data of `INSERT ... FORMAT <name>` (other than Values) ends at an
 *   empty line, not at `;`.
 * - Comment-only text after the last statement is not a statement.
 */
export function splitStatements(text: string): Statement[] {
  const out: Statement[] = [];
  const n = text.length;
  let echo = false;
  let tokens = lex(text, testTagsLength(text));
  let i = 0;
  for (;;) {
    while (tokens[i]?.type === "Whitespace") i++;
    if (nextSignificant(tokens, i) === tokens.length) return out;
    const first = i;
    const begin = tokens[first]!.begin;
    const end = statementEnd(text, tokens, first);
    // Consume the semicolons after the statement.
    let pos = end;
    if (text.charAt(end) === ";") {
      while (tokens[i]!.begin < end) i++;
      while (tokens[i]?.type === "Semicolon") {
        pos = tokens[i]!.end;
        i = nextSignificant(tokens, i + 1);
      }
    }
    // Add the same-line trailing comment when the next statement starts after
    // the end of this line.
    let newline = text.indexOf("\n", pos);
    if (newline < 0) newline = n;
    if (newline <= (tokens[i]?.begin ?? n)) pos = newline;
    const sql =
      text.charAt(end) === ";"
        ? text.slice(begin, end + 1)
        : trimEndSpace(text.slice(begin, end));
    // The last statement has no `;`: clickhouse-client echoes all the rest of
    // the text, with its trailing newlines.
    const full =
      end === n ? text.slice(begin) : trimEndSpace(text.slice(begin, pos));
    const hint = parseTestHint(full);
    if (hint.echo !== null) echo = hint.echo;
    out.push({ sql, full, hint, echo });
    i = first;
    while (i < tokens.length && tokens[i]!.end <= pos) i++;
    // Inline data is not SQL, so an open quote in it can hide the statements
    // after it, and a block comment can go on after the line. When a token
    // covers the start of the next statement, read the tokens again from there.
    const t = tokens[i];
    if (t && t.begin < pos && t.type !== "Whitespace") {
      tokens = lex(text, pos);
      i = 0;
    }
  }
}

/** The index of the first significant token from `i` on, or the length. */
function nextSignificant(tokens: Token[], i: number): number {
  while (i < tokens.length && !isSignificant(tokens[i]!)) i++;
  return i;
}
