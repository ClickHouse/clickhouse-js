import { compileRowBinaryWithNamesAndTypes } from "@clickhouse/rowbinary/readers/rowBinaryWithNamesAndTypes";
import { Cursor } from "@clickhouse/rowbinary/readers/core";
import { compileRowRenderers, setDefaultTimeZone } from "../tsv-serialize.js";
import {
  bareWord,
  depthChange,
  leadingKeyword,
  significantTokens,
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
 * and whose `.reference` is in that other format). In `EXPLAIN AST`, a `FORMAT`
 * of the explained query does not count: the server writes the result of the
 * EXPLAIN in `default_format`.
 */
export function shouldDecode(stmt: string): boolean {
  // The keyword first: the FORMAT scan would also read the inline data of an
  // INSERT.
  return (
    RESULT_KEYWORDS.has(leadingKeyword(stmt)) &&
    (!hasExplicitFormat(stmt) || explainedQueryOwnsFormat(stmt))
  );
}

/**
 * Whether `stmt` has a top-level `FORMAT <name>` clause. The name can be
 * quoted, as in FORMAT `Null`. Only a semicolon, a SETTINGS clause or the end
 * of the query can follow the name. Otherwise FORMAT is an identifier, as in
 * `SELECT format FROM t`. It is one too when a clause keyword follows it, as in
 * `ORDER BY format DESC`.
 */
function hasExplicitFormat(stmt: string): boolean {
  const tokens = significantTokens(stmt);
  let depth = 0;
  return tokens.some((t, i) => {
    depth += depthChange(t);
    if (depth !== 0 || bareWord(stmt, t) !== "FORMAT") return false;
    if (tokens[i - 1]?.type === "Dot") return false;
    const name = tokens[i + 1];
    const word = bareWord(stmt, name);
    if (
      name?.type !== "QuotedIdentifier" &&
      (word === "" || isClauseKeyword(word))
    ) {
      return false;
    }
    const after = tokens[i + 2];
    return (
      after === undefined ||
      after.type === "Semicolon" ||
      bareWord(stmt, after) === "SETTINGS"
    );
  });
}

/**
 * The first words of the explained queries that can always take a `FORMAT`
 * clause. Other statements stay on passthrough, because it depends on their kind:
 * `CREATE TABLE` can take one, `CREATE USER` cannot.
 */
const FORMAT_OWNERS = new Set([
  "SELECT",
  "WITH",
  "FROM",
  "INSERT",
  "SHOW",
  "DESC",
  "DESCRIBE",
  "EXISTS",
  "EXPLAIN",
]);

/**
 * Whether the top-level `FORMAT` clause of an `EXPLAIN AST` belongs to the
 * explained query (`ParserExplainQuery` of the server). The server parses that
 * query with the `FORMAT` that it can take; only the rest is of the `EXPLAIN`.
 *
 * When this function cannot be sure, it returns false: a statement on
 * passthrough gives the correct text, but a decoder cannot read the output of a
 * `FORMAT` that is of the `EXPLAIN`.
 */
function explainedQueryOwnsFormat(stmt: string): boolean {
  const tokens = significantTokens(stmt);
  const word = (i: number): string => bareWord(stmt, tokens[i]);
  if (word(0) !== "EXPLAIN" || word(1) !== "AST") return false;

  // Skip the settings of the EXPLAIN: `EXPLAIN AST graph = 0, optimize = 0 ...`.
  let first = 2;
  while (tokens[first + 1]?.type === "Equals") {
    first += tokens[first + 3]?.type === "Comma" ? 4 : 3;
  }

  const topLevel: string[] = [];
  // The words in the parentheses that the explained query starts with.
  const inParens: string[] = [];
  const startsWithParens = tokens[first]?.type === "OpeningRoundBracket";
  let inFirstParens = startsWithParens;
  let depth = 0;
  for (let i = first; i < tokens.length; i++) {
    depth += depthChange(tokens[i]!);
    if (depth === 0) {
      inFirstParens = false;
      topLevel.push(word(i));
    } else if (inFirstParens) {
      inParens.push(word(i));
    }
  }

  // The explained query takes one FORMAT. A second one is of the EXPLAIN.
  if (topLevel.filter((w) => w === "FORMAT").length !== 1) return false;
  // `INSERT INTO t (SELECT 1) SETTINGS ... FORMAT TSV`: the INSERT ends at the
  // SETTINGS. `INSERT INTO t VALUES FORMAT TSV`: the INSERT ends at the VALUES.
  if (
    topLevel.includes("INSERT") &&
    (topLevel.includes("SETTINGS") || topLevel.includes("VALUES"))
  ) {
    return false;
  }
  if (!startsWithParens) return FORMAT_OWNERS.has(topLevel[0]!);
  // Only a SELECT without output clauses continues after its parentheses. For
  // another query, the FORMAT after the parentheses is of the EXPLAIN.
  // inParens[0] is the parenthesis.
  return (
    ["SELECT", "WITH", "FROM"].includes(inParens[1]!) &&
    !["FORMAT", "SETTINGS", "OUTFILE", "INSERT"].some((w) =>
      inParens.includes(w),
    )
  );
}
