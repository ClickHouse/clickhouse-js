import { describe, expect, it } from "vitest";
import { lex } from "../src/lexer.js";

function tokens(text: string, from = 0): [string, string][] {
  return lex(text, from).map((t) => [t.type, text.slice(t.begin, t.end)]);
}

describe("lex", () => {
  it("gives offsets in the string, not in its UTF-8 bytes", () => {
    expect(tokens("SELECT '\u00e9\u{1f44d}', “c”")).toEqual([
      ["BareWord", "SELECT"],
      ["Whitespace", " "],
      ["StringLiteral", "'\u00e9\u{1f44d}'"],
      ["Comma", ","],
      ["Whitespace", " "],
      ["QuotedIdentifier", "“c”"],
    ]);
  });

  it("counts a byte order mark as whitespace", () => {
    expect(tokens("\ufeffSELECT")).toEqual([
      ["Whitespace", "\ufeff"],
      ["BareWord", "SELECT"],
    ]);
  });

  it("goes on after a character that the lexer does not know", () => {
    expect(tokens("a ! \u{1f44d};b")).toEqual([
      ["BareWord", "a"],
      ["Whitespace", " "],
      ["ErrorSingleExclamationMark", "!"],
      ["Whitespace", " "],
      ["Error", "\u{1f44d}"],
      ["Semicolon", ";"],
      ["BareWord", "b"],
    ]);
  });

  it("starts at the given offset", () => {
    expect(tokens("it's; b", 4)).toEqual([
      ["Semicolon", ";"],
      ["Whitespace", " "],
      ["BareWord", "b"],
    ]);
  });
});
