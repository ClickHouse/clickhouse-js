/// A small purpose-built tokenizer for ClickHouse data-type strings.
///
/// Type strings use a tiny slice of the SQL grammar — identifiers (bare,
/// backtick- or double-quoted), single-quoted string literals, numbers, and a
/// handful of punctuation tokens. Rather than vendor the full ClickHouse
/// `Lexer` (and its `UTF8Helpers` / `find_symbols` dependencies), this covers
/// exactly that slice, keeping the library free of any ClickHouse headers.
///
/// This is a faithful TypeScript port of the original C++ lexer.

/// A plain `const` object rather than a TS `enum`, so the source is erasable
/// and runs under Node's native type-stripping (which rejects `enum`). The
/// companion type below makes `TokenType` usable as both a value and a type.
export const TokenType = {
  End: "End", /// end of input
  Word: "Word", /// bare identifier / keyword, e.g. UInt8, Array, SIGNED
  QuotedIdent: "QuotedIdent", /// `backtick` or "double"-quoted identifier (decoded)
  Number: "Number", /// numeric literal (raw text, no sign)
  String: "String", /// single-quoted string literal (decoded)
  OpeningParen: "OpeningParen", /// (
  ClosingParen: "ClosingParen", /// )
  Comma: "Comma", /// ,
  Equals: "Equals", /// =
  Minus: "Minus", /// -
  Plus: "Plus", /// +
  Dot: "Dot", /// .
  Error: "Error", /// malformed token; `text` holds the message
} as const;
export type TokenType = (typeof TokenType)[keyof typeof TokenType];

export interface Token {
  type: TokenType;
  /// Word/Number: raw source text. QuotedIdent/String: decoded content.
  /// Error: the error message.
  text: string;
  /// Number only: true when the literal has a fractional part or exponent.
  is_float: boolean;
  /// Byte offset of the token start in the input (for diagnostics).
  begin: number;
}

function isSpace(c: string): boolean {
  return (
    c === " " ||
    c === "\t" ||
    c === "\n" ||
    c === "\r" ||
    c === "\f" ||
    c === "\v"
  );
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isHexDigit(c: string): boolean {
  return isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F");
}

function isBinaryDigit(c: string): boolean {
  return c === "0" || c === "1";
}

/// Value of a character that passed `isHexDigit`.
function hexDigitValue(c: string): number {
  if (c >= "0" && c <= "9") return c.charCodeAt(0) - "0".charCodeAt(0);
  if (c >= "a" && c <= "f") return c.charCodeAt(0) - "a".charCodeAt(0) + 10;
  return c.charCodeAt(0) - "A".charCodeAt(0) + 10;
}

function isWordFirst(c: string): boolean {
  return (
    (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$"
  );
}

function isWordChar(c: string): boolean {
  return isWordFirst(c) || isDigit(c);
}

interface DecodeResult {
  ok: boolean;
  /// Decoded content (valid when ok is true).
  out: string;
  /// Error message (valid when ok is false).
  error: string;
  /// Position after the token (in/out replacement for `size_t & pos`).
  pos: number;
}

/// Decode the body of a quoted token (string literal or quoted identifier).
/// `quote` is the surrounding quote character. Handles C-style backslash
/// escapes and the SQL doubled-quote escape (e.g. '' inside '...'). Mirrors
/// the relevant behaviour of `tryReadQuotedStringWithSQLStyle`.
function decodeQuoted(input: string, pos: number, quote: string): DecodeResult {
  const n = input.length;
  let out = "";
  /// pos points at the opening quote.
  ++pos;
  while (pos < n) {
    const c = input[pos] as string;
    if (c === quote) {
      /// Doubled quote -> literal quote.
      if (pos + 1 < n && input[pos + 1] === quote) {
        out += quote;
        pos += 2;
        continue;
      }
      ++pos; /// consume the closing quote
      return { ok: true, out, error: "", pos };
    }
    if (c === "\\") {
      if (pos + 1 >= n) {
        return {
          ok: false,
          out,
          error: "unterminated escape in quoted literal",
          pos,
        };
      }
      const e = input[pos + 1] as string;
      switch (e) {
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "0":
          out += "\0";
          break;
        case "a":
          out += "\x07";
          break;
        case "v":
          out += "\v";
          break;
        /// \\, \', \", \`, and any other char: keep the literal char.
        default:
          out += e;
          break;
      }
      pos += 2;
      continue;
    }
    out += c;
    ++pos;
  }
  return { ok: false, out, error: "unterminated quoted literal", pos };
}

/// `TextDecoder` is a runtime global in every environment this package
/// supports (Node >= 22 and all modern browsers), but it is not part of the
/// `ES2022` lib this package compiles against. Declare just the slice used
/// here, as `json.ts` does. `ignoreBOM` keeps a leading BOM in the decoded
/// bytes part of the label instead of dropping it.
declare const TextDecoder: new (
  label?: string,
  options?: { ignoreBOM?: boolean },
) => { decode(input?: Uint8Array): string };

const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/// Decode a hexadecimal (`x'...'`) or binary (`b'...'`) string literal. The
/// prefix starts at `pos` and is followed by a single quote. Mirrors the
/// server's `hexStringDecode` / `binStringDecode`: an odd leading hexadecimal
/// digit is a single low nibble, a leading partial group of bits is the first
/// byte, and the resulting bytes are decoded as UTF-8.
function decodePrefixedQuoted(
  input: string,
  pos: number,
  prefix: string,
): DecodeResult {
  const n = input.length;
  const isHex = prefix === "x" || prefix === "X";
  /// Skip the prefix and the opening quote.
  const start = pos + 2;
  let p = start;

  while (p < n && input[p] !== "'") {
    const valid = isHex
      ? isHexDigit(input[p] as string)
      : isBinaryDigit(input[p] as string);
    if (!valid)
      return {
        ok: false,
        out: "",
        error: isHex
          ? "invalid hexadecimal string literal"
          : "invalid binary string literal",
        pos: p,
      };
    ++p;
  }

  if (p >= n)
    return { ok: false, out: "", error: "unterminated quoted literal", pos: p };

  const bytes: number[] = [];
  if (isHex) {
    let q = start;
    /// An odd number of digits starts with a single low nibble: `x'6'` is
    /// the byte 0x06, and `x'4c3a9'` is 0x04, 0xc3, 0xa9.
    if ((p - start) % 2 === 1) {
      bytes.push(hexDigitValue(input[q] as string));
      ++q;
    }
    while (q < p) {
      bytes.push(
        hexDigitValue(input[q] as string) * 16 +
          hexDigitValue(input[q + 1] as string),
      );
      q += 2;
    }
  } else if (p !== start) {
    /// The leading `(bits % 8)` bits form one byte. As in the server, a
    /// leading partial group that is zero is only kept when no full bytes
    /// follow it.
    let q = start;
    let left = 0;
    let left_cnt = (p - start) % 8;
    for (; left_cnt > 0; --left_cnt) {
      left = (left << 1) | (input[q] === "1" ? 1 : 0);
      ++q;
    }
    if (left !== 0 || q === p) bytes.push(left);
    while (q < p) {
      let byte = 0;
      for (let i = 0; i < 8; ++i) {
        byte = (byte << 1) | (input[q] === "1" ? 1 : 0);
        ++q;
      }
      bytes.push(byte);
    }
  }

  return {
    ok: true,
    out: utf8Decoder.decode(Uint8Array.from(bytes)),
    error: "",
    pos: p + 1,
  };
}

/// Tokenize the whole input. The returned array always ends with an `End`
/// token. A malformed token yields a single trailing `Error` token.
export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let pos = 0;
  const n = input.length;

  const fail = (at: number, msg: string): void => {
    tokens.push({
      type: TokenType.Error,
      text: msg,
      is_float: false,
      begin: at,
    });
  };

  const consumeDigits = (isValidDigit: (c: string) => boolean): number => {
    let count = 0;
    while (pos < n) {
      const ch = input[pos] as string;
      if (isValidDigit(ch)) {
        ++pos;
        ++count;
        continue;
      }
      if (
        ch === "_" &&
        count > 0 &&
        pos + 1 < n &&
        isValidDigit(input[pos + 1] as string)
      ) {
        ++pos;
        continue;
      }
      break;
    }
    return count;
  };

  while (pos < n) {
    const c = input[pos] as string;

    if (isSpace(c)) {
      ++pos;
      continue;
    }

    const start = pos;

    switch (c) {
      case "(":
        tokens.push({
          type: TokenType.OpeningParen,
          text: "(",
          is_float: false,
          begin: start,
        });
        ++pos;
        continue;
      case ")":
        tokens.push({
          type: TokenType.ClosingParen,
          text: ")",
          is_float: false,
          begin: start,
        });
        ++pos;
        continue;
      case ",":
        tokens.push({
          type: TokenType.Comma,
          text: ",",
          is_float: false,
          begin: start,
        });
        ++pos;
        continue;
      case "=":
        tokens.push({
          type: TokenType.Equals,
          text: "=",
          is_float: false,
          begin: start,
        });
        ++pos;
        continue;
      case "-":
        tokens.push({
          type: TokenType.Minus,
          text: "-",
          is_float: false,
          begin: start,
        });
        ++pos;
        continue;
      case "+":
        tokens.push({
          type: TokenType.Plus,
          text: "+",
          is_float: false,
          begin: start,
        });
        ++pos;
        continue;
      default:
        break;
    }

    /// A dot may start a fractional number (.5) or be a standalone separator.
    if (c === "." && !(pos + 1 < n && isDigit(input[pos + 1] as string))) {
      tokens.push({
        type: TokenType.Dot,
        text: ".",
        is_float: false,
        begin: start,
      });
      ++pos;
      continue;
    }

    /// Quoted identifiers.
    if (c === "`" || c === '"') {
      const r = decodeQuoted(input, pos, c);
      pos = r.pos;
      if (!r.ok) {
        fail(start, r.error);
        break;
      }
      tokens.push({
        type: TokenType.QuotedIdent,
        text: r.out,
        is_float: false,
        begin: start,
      });
      continue;
    }

    /// Hexadecimal and binary string literals (`x'61'`, `b'01100001'`).
    if (
      (c === "x" || c === "X" || c === "b" || c === "B") &&
      pos + 1 < n &&
      input[pos + 1] === "'"
    ) {
      const r = decodePrefixedQuoted(input, pos, c);
      pos = r.pos;
      if (!r.ok) {
        fail(start, r.error);
        break;
      }
      tokens.push({
        type: TokenType.String,
        text: r.out,
        is_float: false,
        begin: start,
      });
      continue;
    }

    /// String literal.
    if (c === "'") {
      const r = decodeQuoted(input, pos, c);
      pos = r.pos;
      if (!r.ok) {
        fail(start, r.error);
        break;
      }
      tokens.push({
        type: TokenType.String,
        text: r.out,
        is_float: false,
        begin: start,
      });
      continue;
    }

    /// Number.
    if (isDigit(c) || c === ".") {
      let is_float = false;
      /// hexadecimal and binary integer literals
      if (c === "0" && pos + 1 < n) {
        const next = input[pos + 1] as string;
        if (next === "x" || next === "X") {
          pos += 2;
          if (consumeDigits(isHexDigit) === 0) {
            fail(start, "invalid hexadecimal numeric literal");
            break;
          }
          tokens.push({
            type: TokenType.Number,
            text: input.substring(start, pos),
            is_float: false,
            begin: start,
          });
          continue;
        }
        if (next === "b" || next === "B") {
          pos += 2;
          if (consumeDigits(isBinaryDigit) === 0) {
            fail(start, "invalid binary numeric literal");
            break;
          }
          tokens.push({
            type: TokenType.Number,
            text: input.substring(start, pos),
            is_float: false,
            begin: start,
          });
          continue;
        }
      }
      /// integer part
      consumeDigits(isDigit);
      /// fraction
      if (pos < n && input[pos] === ".") {
        is_float = true;
        ++pos;
        consumeDigits(isDigit);
      }
      /// exponent
      if (pos < n && (input[pos] === "e" || input[pos] === "E")) {
        is_float = true;
        ++pos;
        if (pos < n && (input[pos] === "+" || input[pos] === "-")) ++pos;
        consumeDigits(isDigit);
      }
      tokens.push({
        type: TokenType.Number,
        text: input.substring(start, pos),
        is_float,
        begin: start,
      });
      continue;
    }

    /// Bare word / identifier / keyword.
    if (isWordFirst(c)) {
      while (pos < n && isWordChar(input[pos] as string)) ++pos;
      tokens.push({
        type: TokenType.Word,
        text: input.substring(start, pos),
        is_float: false,
        begin: start,
      });
      continue;
    }

    fail(start, "unexpected character '" + c + "'");
    break;
  }

  tokens.push({ type: TokenType.End, text: "", is_float: false, begin: pos });
  return tokens;
}
