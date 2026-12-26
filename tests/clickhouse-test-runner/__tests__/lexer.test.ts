import { describe, expect, it } from "vitest";
import { lex } from "../src/lexer.js";

function tokens(text: string, from = 0): [string, string][] {
  return [...lex(text, from)].map((t) => [t.type, text.slice(t.begin, t.end)]);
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

  it("reads a long text of unknown characters in one pass", () => {
    const text = "\u044f".repeat(200_000) + ";";
    const last = [...lex(text)].at(-1);
    expect(last).toEqual({ type: "Semicolon", begin: 200_000, end: 200_001 });
  });

  it("does not go on after another call", () => {
    const first = lex("a b");
    first.next();
    lex("c").next();
    expect(() => first.next()).toThrow("Another lex() call is active");
  });

  it("starts at the given offset", () => {
    expect(tokens("it's; b", 4)).toEqual([
      ["Semicolon", ";"],
      ["Whitespace", " "],
      ["BareWord", "b"],
    ]);
  });

  it("starts at the given offset after non-ASCII text", () => {
    const text = "SELECT 'é'; SELECT “👍”; SELECT 'я'";
    const offsets = [11, 24, 0, 11, 24];
    const expected = offsets.map((from) => tokens(text.slice(from)));
    // Forward, back, and again after another text of the same length.
    const other = text.replace("'я'", " 42");
    const actual = offsets.map((from) => tokens(text, from));
    expect(tokens(other, 24).at(-1)).toEqual(["Number", "42"]);
    actual.push(tokens(text, 24));
    expect(actual).toEqual([...expected, expected[1]]);
    expect(expected[1]!.at(-1)).toEqual(["StringLiteral", "'я'"]);
  });

  it("refuses an offset that is not between two characters", () => {
    expect(() => lex("👍x", 1).next()).toThrow(RangeError);
    expect(() => lex("x", -1).next()).toThrow(RangeError);
    expect(tokens("👍x", 2)).toEqual([["BareWord", "x"]]);
  });
});
