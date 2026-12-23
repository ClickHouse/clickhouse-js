// Lexical helpers for the statement splitter, the test hints and the session
// state. They follow the lexer of the ClickHouse server: quoted strings and
// identifiers with backslash escapes and doubled quotes, `--`, `//`, `#!` and
// `# ` line comments, nested block comments, `$tag$` heredocs, and the Unicode
// whitespace that the server lexer skips. Ported from the harness of
// clickhouse-connect (tests/clickhouse-test-runner/clickhouse_test_runner/lexer.py).

/**
 * ASCII whitespace, and the Unicode whitespace that the ClickHouse lexer also
 * skips (text copied from word processors).
 */
const SPACE = new Set<string>([
  " ",
  "\t",
  "\n",
  "\r",
  "\f",
  "\v",
  "\u0085",
  " ",
  "᠎",
  ...Array.from({ length: 0x200e - 0x2000 }, (_, k) =>
    String.fromCharCode(0x2000 + k),
  ),
  " ",
  " ",
  " ",
  " ",
  "⁠",
  "　",
  "﻿",
]);

export function isSpace(c: string): boolean {
  return SPACE.has(c);
}

/** `[A-Za-z0-9_]`, as `isWordCharASCII` of the server lexer. */
export function isWordChar(c: string): boolean {
  return (
    c === "_" ||
    (c >= "a" && c <= "z") ||
    (c >= "A" && c <= "Z") ||
    (c >= "0" && c <= "9")
  );
}

/** The end offset of the word that starts at `i` (`i` when there is none). */
export function wordEnd(text: string, i: number): number {
  let j = i;
  while (j < text.length && isWordChar(text.charAt(j))) j++;
  return j;
}

/** `[A-Za-z_]`: the first character of a bare identifier. */
export function isIdentifierStart(c: string): boolean {
  return c === "_" || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
}

/**
 * The end offset of the bare identifier that starts at `i`. After its first
 * character, an identifier can also have `$` (`cost$usd$`). A number does not
 * take the dollar continuation: `1$$a;b$$` is a number followed by a heredoc.
 */
export function identifierEnd(text: string, i: number): number {
  let j = wordEnd(text, i);
  if (!isIdentifierStart(text.charAt(i))) return j;
  while (
    j < text.length &&
    (text.charAt(j) === "$" || isWordChar(text.charAt(j)))
  ) {
    j++;
  }
  return j;
}

/**
 * The end offset of the numeric token that starts at `i`, including decimal,
 * hex and binary numbers, `_` separators, decimal exponents (`1.e3`) and
 * hex exponents (`0x1p3`). ClickHouse has no octal prefix. A following `$`
 * starts a heredoc. Word characters that follow the number (`1select`, or the
 * `e` of an incomplete exponent such as `1e` or `1.e-`) belong to the same
 * bare word, as in the ClickHouse lexer.
 */
export function numberEnd(text: string, i: number): number {
  if (isTupleIndex(text, i)) {
    let j = i;
    while (j < text.length && text.charAt(j) >= "0" && text.charAt(j) <= "9") {
      j++;
    }
    return j;
  }
  return wordEnd(text, numericPartEnd(text, i));
}

/**
 * Whether the digits at `i` are a tuple index (`t.1.field`): a dot that ends a
 * value (a name, which can end in `$`, a closing bracket or a closing quote).
 * The server lexer reads only the digits then, so the `.field` that follows is
 * a separate name. After whitespace, an opening bracket, a comma or an
 * operator, the dot starts a number (`.5`) instead.
 */
function isTupleIndex(text: string, i: number): boolean {
  if (i < 2 || text.charAt(i - 1) !== ".") return false;
  const before = text.charAt(i - 2);
  return !isSpace(before) && !"([{,;+-*/%=<>!|&^~:?".includes(before);
}

function numericPartEnd(text: string, i: number): number {
  const isDigit = (c: string): boolean => c >= "0" && c <= "9";
  const isHexDigit = (c: string): boolean => /[0-9a-fA-F]/.test(c);
  const n = text.length;
  let j = i;
  const digits = (isD: (c: string) => boolean): void => {
    while (j < n && (isD(text.charAt(j)) || text.charAt(j) === "_")) j++;
  };
  const exponent = (marker: string): void => {
    if (j >= n || text.charAt(j).toLowerCase() !== marker) return;
    let k = j + 1;
    if (k < n && (text.charAt(k) === "+" || text.charAt(k) === "-")) k++;
    if (k < n && isDigit(text.charAt(k))) {
      j = k + 1;
      digits(isDigit);
    }
  };
  if (text.charAt(j) === "0" && j + 1 < n) {
    const next = text.charAt(j + 1).toLowerCase();
    if (next === "x") {
      j += 2;
      digits(isHexDigit);
      if (j < n && text.charAt(j) === ".") {
        j++;
        digits(isHexDigit);
      }
      exponent("p");
      return j;
    }
    if (next === "b") {
      // The server lexer reads the digits of a binary number as decimal
      // digits, then a fraction and a decimal exponent (`0b1.e2`).
      j += 2;
    }
  }
  digits(isDigit);
  if (j < n && text.charAt(j) === ".") {
    j++;
    digits(isDigit);
  }
  exponent("e");
  return j;
}

/** The closing quote of each Unicode quote: strings ‘…’, identifiers “…”. */
const UNICODE_CLOSING_QUOTE = new Map([
  ["‘", "’"],
  ["“", "”"],
]);

/**
 * The offset after the string (‘…’) or identifier (“…”) in Unicode quotes that
 * starts at `i`, or 0 when `i` does not start one. They have no escapes: the
 * first closing quote ends them.
 */
export function unicodeQuotedEnd(text: string, i: number): number {
  const close = UNICODE_CLOSING_QUOTE.get(text.charAt(i));
  if (close === undefined) return 0;
  const end = text.indexOf(close, i + 1);
  return end < 0 ? text.length : end + 1;
}

/** The offset after the quoted string, identifier or name that starts at `i`. */
export function skipQuoted(text: string, i: number): number {
  const q = text.charAt(i);
  let j = i + 1;
  const n = text.length;
  while (j < n) {
    const c = text.charAt(j);
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === q) {
      // A doubled quote is an escaped quote.
      if (j + 1 < n && text.charAt(j + 1) === q) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j++;
  }
  return n;
}

export function startsLineComment(text: string, i: number): boolean {
  return (
    text.startsWith("--", i) ||
    text.startsWith("//", i) ||
    text.startsWith("#!", i) ||
    text.startsWith("# ", i)
  );
}

/** The offset of the newline that ends the line comment at `i`, or the end. */
export function skipLineComment(text: string, i: number): number {
  const nl = text.indexOf("\n", i);
  return nl < 0 ? text.length : nl;
}

/** The offset after the block comment at `i`. Block comments nest in ClickHouse. */
export function skipBlockComment(text: string, i: number): number {
  let depth = 0;
  let j = i;
  const n = text.length;
  while (j < n - 1) {
    if (text.charAt(j) === "/" && text.charAt(j + 1) === "*") {
      depth++;
      j += 2;
    } else if (text.charAt(j) === "*" && text.charAt(j + 1) === "/") {
      depth--;
      j += 2;
      if (depth === 0) return j;
    } else {
      j++;
    }
  }
  return n;
}

/**
 * The end offset of the `$tag$ ... $tag$` heredoc that starts at `i`, or 0 when
 * the `$` does not open one (an unterminated delimiter is not a heredoc).
 */
export function heredocEnd(text: string, i: number): number {
  const tagEnd = text.indexOf("$", i + 1);
  if (tagEnd < 0) return 0;
  for (let k = i + 1; k < tagEnd; k++) {
    if (!isWordChar(text.charAt(k))) return 0;
  }
  const delim = text.slice(i, tagEnd + 1);
  const end = text.indexOf(delim, tagEnd + 1);
  if (end < 0) return 0;
  return end + delim.length;
}

/**
 * The end offset of what the `$` at `i` starts: a heredoc, or else a bare
 * identifier that starts with `$` (`$1cost$usd$`), which is read whole.
 */
export function dollarEnd(text: string, i: number): number {
  const end = heredocEnd(text, i);
  if (end > 0) return end;
  let j = i + 1;
  while (
    j < text.length &&
    (text.charAt(j) === "$" || isWordChar(text.charAt(j)))
  ) {
    j++;
  }
  return j;
}

export function skipWhitespace(text: string, i: number): number {
  while (i < text.length && isSpace(text.charAt(i))) i++;
  return i;
}

export function skipWhitespaceAndComments(text: string, i: number): number {
  const n = text.length;
  while (i < n) {
    if (isSpace(text.charAt(i))) {
      i++;
    } else if (startsLineComment(text, i)) {
      i = skipLineComment(text, i);
    } else if (text.startsWith("/*", i)) {
      i = skipBlockComment(text, i);
    } else {
      return i;
    }
  }
  return i;
}

export function hasSignificantToken(text: string, i = 0): boolean {
  return skipWhitespaceAndComments(text, i) < text.length;
}

/**
 * `text` with each comment replaced by a space. Quoted strings, quoted
 * identifiers and heredocs do not change.
 */
export function stripComments(text: string): string {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charAt(i);
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuoted(text, i);
    } else if (c === "$") {
      i = dollarEnd(text, i);
    } else if (startsLineComment(text, i) || text.startsWith("/*", i)) {
      parts.push(text.slice(start, i), " ");
      i = text.startsWith("/*", i)
        ? skipBlockComment(text, i)
        : skipLineComment(text, i);
      start = i;
    } else {
      i++;
    }
  }
  parts.push(text.slice(start));
  return parts.join("");
}

/**
 * The first word of a statement in upper case, after comments, whitespace and
 * opening parentheses (`(SELECT ...)`).
 */
export function leadingKeyword(sql: string): string {
  let i = skipWhitespaceAndComments(sql, 0);
  while (i < sql.length && (sql.charAt(i) === "(" || isSpace(sql.charAt(i)))) {
    i = skipWhitespaceAndComments(sql, i + 1);
  }
  return sql.slice(i, wordEnd(sql, i)).toUpperCase();
}
