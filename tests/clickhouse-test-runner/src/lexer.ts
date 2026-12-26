// The tokens of a script, from the lexer of the ClickHouse server.
// `@clickhouse/lexer` is `src/Parsers/Lexer.cpp` compiled to WebAssembly, so the
// shim reads strings, comments, numbers and identifiers as the server does.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { TOKEN_NAMES } from "@clickhouse/lexer";

// The C functions of `upstream/clickhouse_lexer.h` in the package.
// `tokenizeSync` of the package stops at the first error token, but
// clickhouse-client goes on after it, and inline data has many of them.
const wasm = new WebAssembly.Instance(
  new WebAssembly.Module(
    readFileSync(
      createRequire(import.meta.url).resolve("@clickhouse/lexer/lexer.wasm"),
    ),
  ),
).exports as unknown as {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global<"i32">;
  clickhouse_lexer_size: WebAssembly.Global<"i32">;
  clickhouse_lexer_create(
    lexer: number,
    begin: number,
    end: number,
    maxQuerySize: number,
  ): void;
  clickhouse_lexer_next_token(
    lexer: number,
    outBegin: number,
    outEnd: number,
  ): number;
  clickhouse_lexer_token_is_end(type: number): number;
};

export interface Token {
  /** The name of the token type in `src/Parsers/Lexer.h`, such as `BareWord`. */
  type: string;
  /** The offsets of the token in the string. */
  begin: number;
  end: number;
}

let activeCall = 0;

/**
 * Read the tokens of `text` from the offset `from` to the end. Whitespace,
 * comments and errors are tokens too, so the tokens cover all of the text. All
 * calls use the same memory: a new call ends the one before it.
 */
export function* lex(text: string, from = 0): Generator<Token, undefined> {
  const call = ++activeCall;
  const bytes = Buffer.from(text.slice(from));
  // The buffers must start at `__heap_base`: the stack of the module is below.
  // `clickhouse_lexer_size.value` is the address of the size, 1024. That is more
  // than the size, and the package uses it in the same way.
  const lexer = wasm.__heap_base.value;
  const textBegin = lexer + wasm.clickhouse_lexer_size.value;
  const textEnd = textBegin + bytes.length;
  const outBegin = textEnd;
  const outEnd = outBegin + 4;
  const missing = outEnd + 4 - wasm.memory.buffer.byteLength;
  if (missing > 0) wasm.memory.grow(Math.ceil(missing / 65536));
  const memory = Buffer.from(wasm.memory.buffer);
  memory.set(bytes, textBegin);

  let begin = from;
  let byteBegin = textBegin;
  wasm.clickhouse_lexer_create(lexer, textBegin, textEnd, 0);
  for (;;) {
    const type = wasm.clickhouse_lexer_next_token(lexer, outBegin, outEnd);
    if (wasm.clickhouse_lexer_token_is_end(type)) return;
    const byteEnd = memory.readUInt32LE(outEnd);
    // The lexer counts UTF-8 bytes, a token has offsets in the string.
    const end = begin + memory.toString("utf8", byteBegin, byteEnd).length;
    yield { type: TOKEN_NAMES[type]!, begin, end };
    if (call !== activeCall) throw new Error("Another lex() call is active");
    begin = end;
    byteBegin = byteEnd;
  }
}

export function isSignificant(t: Token): boolean {
  return t.type !== "Whitespace" && t.type !== "Comment";
}

/** The tokens of `text` without whitespace and comments. */
export function significantTokens(text: string): Token[] {
  return [...lex(text)].filter(isSignificant);
}

/** The upper-case text of a bare word, or "" for another token or no token. */
export function bareWord(text: string, t: Token | undefined): string {
  return t?.type === "BareWord" ? text.slice(t.begin, t.end).toUpperCase() : "";
}

/** The name in an identifier token, without its quotes. */
export function identifierName(text: string, t: Token): string {
  const name = text.slice(t.begin, t.end);
  if (t.type !== "QuotedIdentifier") return name;
  const q = name.charAt(0);
  const body = name.slice(1, -1);
  // Unicode quotes have no escapes.
  if (q === "“") return body;
  return body
    .split(q + q)
    .join(q)
    .replace(/\\(.)/g, "$1");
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

/**
 * The first word of a statement in upper case, after comments, whitespace and
 * opening parentheses (`(SELECT ...)`).
 */
export function leadingKeyword(sql: string): string {
  for (const t of lex(sql)) {
    if (isSignificant(t) && t.type !== "OpeningRoundBracket") {
      return bareWord(sql, t);
    }
  }
  return "";
}
