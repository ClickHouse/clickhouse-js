// The tokens of a script, from the lexer of the ClickHouse server.
// `@clickhouse/lexer` is `src/Parsers/Lexer.cpp` compiled to WebAssembly, so the
// shim reads strings, comments, numbers and identifiers as the server does.

import { loadLexer, TOKEN_NAMES, tokenizeSync } from "@clickhouse/lexer";

await loadLexer();

export interface Token {
  /** The name of the token type in `src/Parsers/Lexer.h`, such as `BareWord`. */
  type: string;
  /** The offsets of the token in the string (the package gives UTF-8 offsets). */
  begin: number;
  end: number;
}

/**
 * The tokens of `text` from the offset `from` to the end. Whitespace and
 * comments are tokens too. The package stops after an error token;
 * clickhouse-client goes on, so the loop starts again behind the error.
 */
export function lex(text: string, from = 0): Token[] {
  const out: Token[] = [];
  let pos = from;
  while (pos < text.length) {
    const rest = text.slice(pos);
    const bytes = Buffer.from(rest);
    for (const t of tokenizeSync(rest)) {
      const begin = pos;
      // Not `t.text`: the package drops a byte order mark from it.
      pos += bytes.toString("utf8", t.begin, t.end).length;
      out.push({ type: TOKEN_NAMES[t.type]!, begin, end: pos });
    }
  }
  return out;
}

export function isSignificant(t: Token): boolean {
  return t.type !== "Whitespace" && t.type !== "Comment";
}

/** The tokens of `text` without whitespace and comments. */
export function significantTokens(text: string): Token[] {
  return lex(text).filter(isSignificant);
}

/** The upper-case text of a bare word, or "" for another token or no token. */
export function bareWord(text: string, t: Token | undefined): string {
  return t?.type === "BareWord" ? text.slice(t.begin, t.end).toUpperCase() : "";
}

/** 1 for an opening parenthesis or bracket, -1 for a closing one, else 0. */
export function depthChange(t: Token): number {
  switch (t.type) {
    case "OpeningRoundBracket":
    case "OpeningSquareBracket":
      return 1;
    case "ClosingRoundBracket":
    case "ClosingSquareBracket":
      return -1;
    default:
      return 0;
  }
}

/** `text` with each comment replaced by a space. */
export function stripComments(text: string): string {
  return lex(text)
    .map((t) => (t.type === "Comment" ? " " : text.slice(t.begin, t.end)))
    .join("");
}

/**
 * The first word of a statement in upper case, after comments, whitespace and
 * opening parentheses (`(SELECT ...)`).
 */
export function leadingKeyword(sql: string): string {
  const first = significantTokens(sql).find(
    (t) => t.type !== "OpeningRoundBracket",
  );
  return bareWord(sql, first);
}
