// Split a multi-query script into statements, as clickhouse-client does (see
// ClientBase::executeMultiQuery and TestHint.cpp of ClickHouse/ClickHouse).
// Ported from the harness of clickhouse-connect (clickhouse_test_runner/split.py).

import {
  bareWord,
  depthChange,
  identifierName,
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
 * SQL words that can follow a table, a column or an alias named `format`, as in
 * `INSERT INTO t SELECT format FROM s`. No format has such a name, so after
 * FORMAT they show an identifier, not the FORMAT clause.
 */
const CLAUSE_KEYWORDS = new Set(
  (
    "SELECT FORMAT FROM WHERE PREWHERE AS AND OR NOT IN IS LIKE ILIKE BETWEEN GROUP ORDER LIMIT OFFSET " +
    "HAVING QUALIFY WINDOW UNION EXCEPT INTERSECT JOIN INNER LEFT RIGHT FULL CROSS ARRAY " +
    "ON USING SETTINGS INTO ASC DESC ASCENDING DESCENDING NULLS COLLATE WITH THEN ELSE END WHEN OVER GLOBAL " +
    "DIV MOD REGEXP FINAL SAMPLE FILL TIES BY"
  ).split(" "),
);

export function isClauseKeyword(word: string): boolean {
  return CLAUSE_KEYWORDS.has(word.toUpperCase());
}

/**
 * The token at an index, or undefined after the end of the text. `forget(i)`
 * says that the tokens before the index `i` are not needed any more.
 */
type TokenAt = ((i: number) => Token | undefined) & {
  forget(i: number): void;
};

/**
 * The tokens of `text` from the offset `from`. A token is read when it is
 * needed, so the lexer does not read inline data, which is not SQL. The reader
 * does not keep the tokens that the splitter forgets, such as the values of a
 * long `INSERT ... VALUES`.
 */
function tokenReader(text: string, from: number): TokenAt {
  const source = lex(text, from);
  let tokens: Token[] = [];
  // The index of tokens[0].
  let first = 0;
  const at = (i: number): Token | undefined => {
    if (i < first) throw new Error(`token ${i} is forgotten`);
    while (first + tokens.length <= i) {
      const next = source.next();
      if (next.done) return undefined;
      tokens.push(next.value);
    }
    return tokens[i - first];
  };
  return Object.assign(at, {
    forget(i: number): void {
      // Drop tokens in blocks, so that the copies take linear time.
      if (i - first < 1024) return;
      tokens = tokens.slice(i - first);
      first = i;
    },
  });
}

/** The index of the first significant token from `i` on, or of the end. */
function nextSignificant(at: TokenAt, i: number): number {
  let t = at(i);
  while (t !== undefined && !isSignificant(t)) t = at(++i);
  return i;
}

/**
 * The offset of the inline data when the FORMAT keyword at the index `i` starts
 * the inline data of an INSERT statement, else -1. `before` is the token before
 * FORMAT. The Values format is excluded: its data ends at `;`, as a query does.
 */
function insertDataStart(
  text: string,
  at: TokenAt,
  i: number,
  before: string,
): number {
  // `t.format` and `FROM t, format` are names.
  if (before === "." || before === ",") return -1;
  const name = at(nextSignificant(at, i + 1));
  if (name?.type === "QuotedIdentifier") {
    // `FROM format "f"` has a quoted alias. The rule is only for a quoted word:
    // AS, FROM and JOIN can be names too, as in `INSERT INTO join FORMAT TSV`.
    if (["AS", "FROM", "JOIN"].includes(before)) return -1;
  } else if (name?.type !== "BareWord") {
    return -1;
  }
  if (identifierName(text, name).toUpperCase() === "VALUES") return -1;
  return isClauseKeyword(bareWord(text, name)) ? -1 : name.end;
}

/**
 * The end of the statement that starts at the token `first`: the offset of its
 * `;`, of the empty line that ends its inline data, or of the end of the text.
 * `index` is the index of the token where it stopped: the `;` or the FORMAT
 * keyword of the inline data. At the end of the text, it is the index after the
 * last token.
 */
function statementEnd(
  text: string,
  at: TokenAt,
  first: number,
): { end: number; inlineData: boolean; index: number } {
  let depth = 0;
  let keyword: string | undefined;
  // After a SELECT, the FORMAT clause comes at the end of the SELECT, so after
  // its top-level FROM: `INSERT INTO t SELECT * FROM input('x UInt8') FORMAT
  // TSV`. Before that FROM, `format` is in the select list.
  let inSelectList = false;
  let before = "";
  let i = first;
  for (let t = at(i); t !== undefined; t = at(++i)) {
    at.forget(i);
    if (!isSignificant(t)) continue;
    if (t.type === "Semicolon" && depth <= 0) {
      return { end: t.begin, inlineData: false, index: i };
    }
    depth += depthChange(t);
    const word = bareWord(text, t);
    const previous = before;
    before = text.slice(t.begin, t.end).toUpperCase();
    keyword ??= word;
    if (depth > 0) continue;
    // `AS select` is an alias.
    if (word === "SELECT" && previous !== "AS") inSelectList = true;
    else if (word === "FROM") inSelectList = false;
    else if (word === "FORMAT" && keyword === "INSERT" && !inSelectList) {
      const dataStart = insertDataStart(text, at, i, previous);
      if (dataStart >= 0) {
        // The inline data ends at an empty line.
        const k = text.indexOf("\n\n", dataStart);
        return { end: k >= 0 ? k : text.length, inlineData: true, index: i };
      }
    }
  }
  return { end: text.length, inlineData: false, index: i };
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
  let echo = false;
  return statementRanges(text).map(({ begin, end, fullEnd }) => {
    const sql =
      text.charAt(end) === ";"
        ? text.slice(begin, end + 1)
        : trimEndSpace(text.slice(begin, end));
    // The last statement has no `;`: clickhouse-client echoes all the rest of
    // the text, with its trailing newlines.
    const full =
      end === text.length
        ? text.slice(begin)
        : trimEndSpace(text.slice(begin, fullEnd));
    const hint = parseTestHint(full);
    if (hint.echo !== null) echo = hint.echo;
    return { sql, full, hint, echo };
  });
}

/**
 * The offsets of each statement: its begin, its end (see `statementEnd`), and
 * the end of `full`.
 */
function statementRanges(
  text: string,
): { begin: number; end: number; fullEnd: number }[] {
  const out: { begin: number; end: number; fullEnd: number }[] = [];
  const n = text.length;
  let at = tokenReader(text, testTagsLength(text));
  let i = 0;
  for (;;) {
    while (at(i)?.type === "Whitespace") i++;
    const first = at(i);
    if (first === undefined || !at(nextSignificant(at, i))) return out;
    const { end, inlineData, index } = statementEnd(text, at, i);
    let fullEnd = end;
    if (!inlineData && end < n) {
      // Consume the semicolons after the statement. The first one is at `index`.
      let k = index;
      while (at(k)?.type === "Semicolon") {
        fullEnd = at(k)!.end;
        k = nextSignificant(at, k + 1);
      }
      // Add the same-line trailing comment when the next statement starts after
      // the end of this line.
      let newline = text.indexOf("\n", fullEnd);
      if (newline < 0) newline = n;
      if (newline <= (at(k)?.begin ?? n)) fullEnd = newline;
    }
    out.push({ begin: first.begin, end, fullEnd });
    if (!inlineData) {
      i = index;
      while ((at(i)?.end ?? Infinity) <= fullEnd) i++;
      const next = at(i);
      if (!next || next.begin >= fullEnd || next.type === "Whitespace")
        continue;
      // A block comment goes on after the end of the line.
    }
    at = tokenReader(text, fullEnd);
    i = 0;
  }
}
