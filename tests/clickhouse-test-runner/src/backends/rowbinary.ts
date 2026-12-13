import { compileRowBinaryWithNamesAndTypes } from "@clickhouse/rowbinary/readers/rowBinaryWithNamesAndTypes";
import { Cursor } from "@clickhouse/rowbinary/readers/core";
import { compileRowRenderers, setDefaultTimeZone } from "../tsv-serialize.js";
import {
  heredocEnd,
  identifierEnd,
  isWordChar,
  leadingKeyword,
  skipBlockComment,
  skipLineComment,
  skipQuoted,
  skipWhitespaceAndComments,
  startsLineComment,
  unicodeQuotedEnd,
  wordEnd,
} from "../lexer.js";
import { appendLog } from "../log.js";
import { isClauseKeyword } from "../split.js";
import { type BackendOptions, Session } from "./shared.js";

/**
 * RowBinary backend: instead of letting ClickHouse write the result text, ask
 * for `RowBinaryWithNamesAndTypes`, decode it with `@clickhouse/rowbinary`'s
 * dynamic header-to-reader path, and write the rows as `TabSeparated`, so that
 * the `.reference` diff of tests/clickhouse-test still applies. Thus each value
 * goes through the decoder.
 *
 * Only statements that return a result set and have no `FORMAT` clause take
 * the decode path. The format comes from the `default_format` setting, so the
 * query text is sent as it is. Other statements run as with the passthrough
 * backend. A decode or write error fails the statement.
 */
export async function executeWithRowBinary(
  opts: BackendOptions,
): Promise<void> {
  const { logPath } = opts;
  const session = new Session(opts.args, logPath);
  await session.run(opts.statements, async (sql) => {
    const decode = shouldDecode(sql);
    appendLog(logPath, decode ? "decode=rowbinary" : "decode=passthrough");
    const result = await session.current.exec({
      query: sql,
      clickhouse_settings: session.requestSettings(
        decode ? "RowBinaryWithNamesAndTypes" : "TabSeparated",
      ),
      query_params: session.queryParams(sql),
    });
    if (!decode) {
      return async () => {
        for await (const chunk of result.stream) {
          process.stdout.write(chunk);
        }
      };
    }
    return async () => {
      // `result.stream` yields Uint8Array chunks; Buffer.concat accepts them
      // and returns a Buffer (what Cursor needs).
      const chunks: Uint8Array[] = [];
      for await (const chunk of result.stream) {
        chunks.push(chunk);
      }
      setDefaultTimeZone(session.timeZone);
      writeDecoded(Buffer.concat(chunks));
    };
  });
}

/** Decode a RowBinaryWithNamesAndTypes result and write it as TSV to stdout. */
function writeDecoded(buf: Buffer): void {
  // A statement that produced no result set yields zero bytes.
  if (buf.length === 0) return;
  const cursor = new Cursor(buf);
  const { types, columnReaders } = compileRowBinaryWithNamesAndTypes(cursor);
  const renderers = compileRowRenderers(types);
  // Decode positionally, column reader by column reader, not via the
  // name-keyed row objects of `readRows`: a Record collapses duplicate column
  // names (`SELECT 1 AS x, 2 AS x`) and reorders integer-like names, and the
  // cells would then not match the header. The response is fully buffered, so
  // read complete rows until the bytes are exhausted.
  const n = columnReaders.length;
  const lines: string[] = [];
  while (cursor.pos < buf.length) {
    const cells = new Array<string>(n);
    for (let i = 0; i < n; i++) {
      cells[i] = renderers[i]!(columnReaders[i]!(cursor));
    }
    lines.push(cells.join("\t"));
  }
  if (lines.length > 0) process.stdout.write(lines.join("\n") + "\n");
}

/** Statements that return a result set whose default text format is TabSeparated. */
const RESULT_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "SHOW",
  "DESC",
  "DESCRIBE",
  "EXISTS",
  "EXPLAIN",
  "VALUES",
]);

/**
 * True when `stmt` should go through the RowBinary decode path: it returns rows
 * and carries no explicit `FORMAT` clause (which would fix its own output text,
 * and whose `.reference` is in that other format).
 */
export function shouldDecode(stmt: string): boolean {
  // The keyword first: the FORMAT scan would also read the inline data of an
  // INSERT.
  return RESULT_KEYWORDS.has(leadingKeyword(stmt)) && !hasExplicitFormat(stmt);
}

/**
 * Whether `stmt` has a top-level `FORMAT <name>` clause. The name can be
 * quoted, as in FORMAT `Null`. Text in quotes, heredocs and comments is not
 * SQL, so a FORMAT there does not count (`SELECT 'FORMAT JSON'`). Ported from
 * the harness of clickhouse-connect (`find_format_clause` in
 * clickhouse_test_runner/formats.py).
 */
function hasExplicitFormat(stmt: string): boolean {
  let depth = 0;
  let i = 0;
  const n = stmt.length;
  while (i < n) {
    const c = stmt.charAt(i);
    const unicodeEnd = unicodeQuotedEnd(stmt, i);
    if (unicodeEnd > 0) {
      i = unicodeEnd;
    } else if (c === "'" || c === '"' || c === "`") {
      i = skipQuoted(stmt, i);
    } else if (startsLineComment(stmt, i)) {
      i = skipLineComment(stmt, i);
    } else if (stmt.startsWith("/*", i)) {
      i = skipBlockComment(stmt, i);
    } else if (c === "$") {
      const end = heredocEnd(stmt, i);
      i = end > 0 ? end : i + 1;
    } else if (c === "(" || c === "[") {
      depth++;
      i++;
    } else if (c === ")" || c === "]") {
      depth--;
      i++;
    } else if (isWordChar(c)) {
      const j = identifierEnd(stmt, i);
      if (
        depth === 0 &&
        stmt.slice(i, j).toUpperCase() === "FORMAT" &&
        (i === 0 || stmt.charAt(i - 1) !== ".")
      ) {
        // `ORDER BY format DESC` ends the query too: a clause keyword after
        // FORMAT shows an identifier named `format`.
        const nameEnd = formatNameEnd(stmt, j);
        if (nameEnd > 0 && endsQuery(stmt, nameEnd)) return true;
      }
      i = j;
    } else {
      i++;
    }
  }
  return false;
}

/** Sort directions that are not clause keywords of the splitter. */
const SORT_DIRECTIONS = new Set(["ASCENDING", "DESCENDING"]);

/**
 * The end offset of the format name after the FORMAT keyword that ends at
 * `j`, or 0 when no format name follows.
 */
function formatNameEnd(stmt: string, j: number): number {
  const k = skipWhitespaceAndComments(stmt, j);
  if (k >= stmt.length) return 0;
  const c = stmt.charAt(k);
  // A quoted name can follow with no space: FORMAT"JSON", FORMAT“JSON”.
  if (c === "`" || c === '"') return skipQuoted(stmt, k);
  if (c === "“") return unicodeQuotedEnd(stmt, k);
  if (k === j) return 0;
  const m = wordEnd(stmt, k);
  const name = stmt.slice(k, m);
  if (
    m === k ||
    isClauseKeyword(name) ||
    SORT_DIRECTIONS.has(name.toUpperCase())
  ) {
    return 0;
  }
  return m;
}

/**
 * Whether the text from `i` on can follow the FORMAT clause of a query:
 * nothing, a semicolon, or a SETTINGS clause. Otherwise FORMAT is an
 * identifier, as in `SELECT format FROM t`.
 */
function endsQuery(stmt: string, i: number): boolean {
  const k = skipWhitespaceAndComments(stmt, i);
  if (k >= stmt.length || stmt.charAt(k) === ";") return true;
  return stmt.slice(k, wordEnd(stmt, k)).toUpperCase() === "SETTINGS";
}
