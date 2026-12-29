import { describe, expect, it } from "vitest";
import { hintLabel, hintMatches, parseTestHint } from "../src/test-hint.js";

describe("parseTestHint", () => {
  it("parses names and numbers to codes", () => {
    expect(
      parseTestHint("SELECT 1; -- { serverError SYNTAX_ERROR }").serverErrors,
    ).toEqual([62]);
    expect(
      parseTestHint("SELECT 1; -- { serverError 153, 6 }").serverErrors,
    ).toEqual([153, 6]);
  });

  it("parses clientError and error", () => {
    expect(
      parseTestHint("SELECT 1; -- { clientError 62 }").clientErrors,
    ).toEqual([62]);
    const h = parseTestHint("SELECT 1; -- { error 62 }");
    expect(h.serverErrors).toEqual([62]);
    expect(h.clientErrors).toEqual([62]);
  });

  it("supports block comments", () => {
    expect(
      parseTestHint("SELECT 1; /* { serverError 62 } */").serverErrors,
    ).toEqual([62]);
  });

  it("ignores a hint in a block comment that is not closed", () => {
    expect(
      parseTestHint("SELECT 1; /* { serverError 62 }").serverErrors,
    ).toEqual([]);
  });

  it("ignores an error hint in a leading comment, but not an echo hint", () => {
    const h = parseTestHint("-- { serverError 62 }\n-- { echo }\nSELECT 1;");
    expect(h.serverErrors).toEqual([]);
    expect(h.echo).toBe(true);
  });

  it("reads the words of a hint with the whitespace of the lexer", () => {
    expect(
      parseTestHint("SELECT 1; -- {serverError\u200b62,43}").serverErrors,
    ).toEqual([62, 43]);
  });

  it("reports a comment inside a hint", () => {
    expect(
      parseTestHint("SELECT 1; -- { serverError 62 -- x }").parseError,
    ).toContain("-- x");
  });

  it("reads a hint in the inline data of an INSERT", () => {
    // clickhouse-client does this on purpose, see ClientBase::executeMultiQuery.
    const sql = "INSERT INTO t FORMAT CSV 'a' -- { serverError 27 }";
    expect(parseTestHint(sql).serverErrors).toEqual([27]);
  });

  it("ignores braces in strings", () => {
    expect(
      parseTestHint("SELECT '-- { serverError 62 }';").serverErrors,
    ).toEqual([]);
  });

  it("reads a trailing hint after dollar identifiers following numbers or punctuation", () => {
    for (const sql of [
      "SELECT 1 AS cost$usd$, '$usd$' AS label; -- { serverError 62 }",
      "SELECT x=cost$usd$, '$usd$' AS label; -- { serverError 62 }",
    ]) {
      expect(parseTestHint(sql).serverErrors).toEqual([62]);
    }
  });

  it("keeps adjacent heredocs before a trailing hint", () => {
    const sql =
      "SELECT $$a b$$$$-- { serverError 43 }$$; -- { serverError 62 }";
    expect(parseTestHint(sql).serverErrors).toEqual([62]);
  });

  it("does not read a hint inside a heredoc after a decimal or exponent number", () => {
    for (const number of [
      "1.e3",
      "1.5e-3",
      "1_000",
      "0x1f",
      "0x1.8p1",
      "0x123p12",
      "0b1010_0101",
    ]) {
      const sql = `SELECT ${number}$$a -- { serverError 43 }\nb$$;`;
      expect(parseTestHint(sql).serverErrors).toEqual([]);
    }
  });

  it("reports an unknown error name and the retry hint", () => {
    expect(
      parseTestHint("SELECT 1; -- { serverError NO_SUCH_ERROR }").parseError,
    ).toMatch(/NO_SUCH_ERROR/);
    expect(
      parseTestHint("SELECT 1; -- { retry 3 until serverError 62 }").parseError,
    ).toMatch(/retry/);
  });

  it("matches codes and gives a label with names", () => {
    const h = parseTestHint("SELECT 1; -- { serverError SYNTAX_ERROR, 1000 }");
    expect(hintMatches(h, 62)).toBe(true);
    expect(hintMatches(h, 1000)).toBe(true);
    expect(hintMatches(h, 1)).toBe(false);
    expect(hintLabel(h)).toBe("serverError SYNTAX_ERROR, POCO_EXCEPTION");
  });
});
