import { describe, expect, it } from "vitest";
import { splitStatements, testTagsLength } from "../src/split.js";

const sqls = (text: string): string[] =>
  splitStatements(text).map((s) => s.sql);

describe("splitStatements", () => {
  it("splits two statements and keeps the ;", () => {
    expect(sqls("SELECT 1; SELECT 2")).toEqual(["SELECT 1;", "SELECT 2"]);
  });

  it("keeps the ; of a single statement", () => {
    expect(sqls("SELECT 1;")).toEqual(["SELECT 1;"]);
  });

  it("returns no statement for empty, blank or comment-only text", () => {
    expect(sqls("")).toEqual([]);
    expect(sqls("   \n\t  ")).toEqual([]);
    expect(sqls("-- only a comment\n/* and another */\n")).toEqual([]);
  });

  it("does not split at a ; in quotes, identifiers and heredocs", () => {
    expect(sqls("SELECT ';'; SELECT \";\"; SELECT `a;b`; SELECT 2")).toEqual([
      "SELECT ';';",
      'SELECT ";";',
      "SELECT `a;b`;",
      "SELECT 2",
    ]);
    expect(sqls("SELECT $doc$it's; a trap$doc$ AS s; SELECT 2")).toEqual([
      "SELECT $doc$it's; a trap$doc$ AS s;",
      "SELECT 2",
    ]);
  });

  it("handles escaped and doubled quotes", () => {
    expect(sqls("SELECT '\\''; SELECT 'a''b'; SELECT 2")).toEqual([
      "SELECT '\\'';",
      "SELECT 'a''b';",
      "SELECT 2",
    ]);
    expect(
      sqls("CREATE TABLE t (`a\\`b` String) ENGINE = Memory; SELECT 1"),
    ).toEqual(["CREATE TABLE t (`a\\`b` String) ENGINE = Memory;", "SELECT 1"]);
  });

  it("ignores ; and quotes in comments, also nested block comments", () => {
    expect(
      sqls("-- it's a; trap\nSELECT 1; /* a /* nested; */ it's; */ SELECT 2"),
    ).toEqual([
      "-- it's a; trap\nSELECT 1;",
      "/* a /* nested; */ it's; */ SELECT 2",
    ]);
  });

  it("treats an unterminated $$ as ordinary characters", () => {
    expect(sqls("SELECT $$; SELECT 2")).toEqual(["SELECT $$;", "SELECT 2"]);
  });

  it("does not split at a ; in parentheses", () => {
    expect(sqls("SELECT (1;2); SELECT 3")).toEqual([
      "SELECT (1;2);",
      "SELECT 3",
    ]);
  });

  it("skips the -- Tags: header", () => {
    const text = "-- Tags: no-fasttest\n-- no-fasttest: reason\n\nSELECT 1;";
    expect(testTagsLength(text)).toBe(text.indexOf("\n\nSELECT") + 1);
    const [st] = splitStatements(text);
    expect(st?.sql).toBe("SELECT 1;");
  });

  it("puts the same-line comment after the ; into full, not into sql", () => {
    const [a, b] = splitStatements(
      "SELECT 1; -- { serverError 1 }\nSELECT 2; -- next\n",
    );
    expect(a?.sql).toBe("SELECT 1;");
    expect(a?.full).toBe("SELECT 1; -- { serverError 1 }");
    expect(b?.full).toBe("SELECT 2; -- next");
  });

  it("ends the inline data of INSERT ... FORMAT at an empty line", () => {
    const text = [
      "INSERT INTO t FORMAT CSV 1,a",
      "2,b;c",
      "",
      "SELECT * FROM t;",
    ].join("\n");
    expect(sqls(text)).toEqual([
      "INSERT INTO t FORMAT CSV 1,a\n2,b;c",
      "SELECT * FROM t;",
    ]);
  });

  it("does not take FORMAT Values or a column named format as inline data", () => {
    expect(sqls("INSERT INTO t FORMAT Values (1);\nSELECT 1;")).toEqual([
      "INSERT INTO t FORMAT Values (1);",
      "SELECT 1;",
    ]);
    expect(sqls("INSERT INTO t SELECT format FROM s;\nSELECT 1;")).toEqual([
      "INSERT INTO t SELECT format FROM s;",
      "SELECT 1;",
    ]);
  });

  it("does not split at a ; in Unicode string or identifier quotes", () => {
    expect(sqls("SELECT ‘;’ AS s;\nSELECT 2;")).toEqual([
      "SELECT ‘;’ AS s;",
      "SELECT 2;",
    ]);
    expect(sqls("SELECT ‘it's; ok’ AS s; SELECT 2;")).toEqual([
      "SELECT ‘it's; ok’ AS s;",
      "SELECT 2;",
    ]);
    expect(sqls("SELECT “a;b” FROM t; SELECT 2;")).toEqual([
      "SELECT “a;b” FROM t;",
      "SELECT 2;",
    ]);
  });

  it("reads $ inside a bare identifier as part of it, not as a heredoc", () => {
    expect(sqls("SELECT 1 AS cost$usd$, '$usd$' AS label;\nSELECT 2;")).toEqual(
      ["SELECT 1 AS cost$usd$, '$usd$' AS label;", "SELECT 2;"],
    );
  });

  it("treats a heredoc after a number as data, not part of an identifier", () => {
    const st = splitStatements(
      "SELECT 1$$a;b$$; -- { serverError SYNTAX_ERROR }\nSELECT 17;",
    );
    expect(st.map((s) => s.sql)).toEqual(["SELECT 1$$a;b$$;", "SELECT 17;"]);
    expect(st[0]?.hint.serverErrors).toEqual([62]);
  });

  it("consumes decimal and exponent parts before checking for a heredoc", () => {
    for (const number of [
      "1.e3",
      "1.5e-3",
      "1_000",
      "0x1f",
      "0x1.8p1",
      "0x123p12",
      "0b1010_0101",
    ]) {
      const sql = `SELECT ${number}$$a;b$$; -- { serverError 62 }\nSELECT 17;`;
      const st = splitStatements(sql);
      expect(st.map((s) => s.sql)).toEqual([
        `SELECT ${number}$$a;b$$;`,
        "SELECT 17;",
      ]);
      expect(st[0]?.hint.serverErrors).toEqual([62]);
    }
  });

  it("keeps a digit-leading bare word whole when looking for FORMAT", () => {
    const sql =
      "CREATE TEMPORARY TABLE review_rows (s String);\n" +
      "INSERT INTO review_rows SELECT s FROM input('s String') AS 1select FORMAT TSV\n" +
      "one\n\nSELECT 19;\nSELECT arraySort(groupArray(s)) FROM review_rows;";
    expect(splitStatements(sql).map((s) => s.sql)).toEqual([
      "CREATE TEMPORARY TABLE review_rows (s String);",
      "INSERT INTO review_rows SELECT s FROM input('s String') AS 1select FORMAT TSV\none",
      "SELECT 19;",
      "SELECT arraySort(groupArray(s)) FROM review_rows;",
    ]);
  });

  it("treats an incomplete exponent as part of the number before a heredoc", () => {
    for (const number of ["1e", "1e+", "1.e-", "1E", "0x1p"]) {
      const sql = `SELECT ${number}$$a;b$$; -- { serverError 62 }\nSELECT 17;`;
      const st = splitStatements(sql);
      expect(st.map((s) => s.sql)).toEqual([
        `SELECT ${number}$$a;b$$;`,
        "SELECT 17;",
      ]);
      expect(st[0]?.hint.serverErrors).toEqual([62]);
    }
  });

  it("keeps a dollar field after a tuple index out of the heredoc scan", () => {
    const sql =
      "CREATE TEMPORARY TABLE r (s String);\n" +
      "INSERT INTO r SELECT tuple(CAST(tuple(s) AS Tuple(`cost$usd$` String))).1.cost$usd$ FROM input('s String') FORMAT TSV\n" +
      "$usd$\n\nSELECT 19;\nSELECT arraySort(groupArray(s)) FROM r;";
    expect(splitStatements(sql).map((s) => s.sql)).toEqual([
      "CREATE TEMPORARY TABLE r (s String);",
      "INSERT INTO r SELECT tuple(CAST(tuple(s) AS Tuple(`cost$usd$` String))).1.cost$usd$ FROM input('s String') FORMAT TSV\n$usd$",
      "SELECT 19;",
      "SELECT arraySort(groupArray(s)) FROM r;",
    ]);
  });

  it("keeps a dollar field after a tuple index that follows a name ending in a dollar or a closing quote", () => {
    for (const prefix of ["t.a$.1", "t.“a”.1", "'x'.1"]) {
      const sql =
        `INSERT INTO r SELECT ${prefix}.cost$usd$ FROM input('s String') FORMAT TSV\n` +
        "$usd$\n\nSELECT 19;";
      expect(splitStatements(sql).map((s) => s.sql)).toEqual([
        `INSERT INTO r SELECT ${prefix}.cost$usd$ FROM input('s String') FORMAT TSV\n$usd$`,
        "SELECT 19;",
      ]);
    }
  });

  it("reads a tuple index after a space, a line break or a comment", () => {
    for (const gap of [" ", "\n  ", "/* c */"]) {
      const insert =
        `INSERT INTO r SELECT t${gap}.1.cost$usd$ FROM input('s String') FORMAT TSV\n` +
        "$usd$";
      expect(sqls(insert + "\n\nSELECT 19;")).toEqual([insert, "SELECT 19;"]);
    }
  });

  it("keeps a dollar-prefixed identifier whole when it does not open a heredoc", () => {
    const sql =
      "CREATE TEMPORARY TABLE r (s String);\n" +
      "INSERT INTO r SELECT s FROM input('s String') AS $1cost$usd$ FORMAT TSV\n" +
      "$usd$\n\nSELECT 19;\nSELECT arraySort(groupArray(s)) FROM r;";
    expect(splitStatements(sql).map((s) => s.sql)).toEqual([
      "CREATE TEMPORARY TABLE r (s String);",
      "INSERT INTO r SELECT s FROM input('s String') AS $1cost$usd$ FORMAT TSV\n$usd$",
      "SELECT 19;",
      "SELECT arraySort(groupArray(s)) FROM r;",
    ]);
    expect(
      splitStatements(
        "SELECT 9 AS $1cost$usd$, '$usd$' AS s FORMAT JSONEachRow;\nSELECT 1;",
      ).map((s) => s.sql),
    ).toEqual([
      "SELECT 9 AS $1cost$usd$, '$usd$' AS s FORMAT JSONEachRow;",
      "SELECT 1;",
    ]);
  });

  it("reads a binary fraction and exponent as one number before a heredoc", () => {
    const st = splitStatements(
      "SELECT 0b1.e2$$a;b$$; -- { serverError 62 }\nSELECT 17;",
    );
    expect(st.map((s) => s.sql)).toEqual([
      "SELECT 0b1.e2$$a;b$$;",
      "SELECT 17;",
    ]);
    expect(st[0]?.hint.serverErrors).toEqual([62]);
  });

  it("reads hints after Unicode quotes and dollar identifiers", () => {
    const [st] = splitStatements(
      "SELECT ‘it's; fine’ + 1; -- { serverError ILLEGAL_TYPE_OF_ARGUMENT }\nSELECT 17;",
    );
    expect(st?.sql).toBe("SELECT ‘it's; fine’ + 1;");
    expect(st?.hint.serverErrors).toEqual([43]);
    const [dollar] = splitStatements(
      "SELECT select$x$ FROM t WHERE s = '$x$'; -- { serverError SYNTAX_ERROR }\nSELECT 17;",
    );
    expect(dollar?.sql).toBe("SELECT select$x$ FROM t WHERE s = '$x$';");
    expect(dollar?.hint.serverErrors).toEqual([62]);
    const [afterNumber] = splitStatements(
      "SELECT 1 AS cost$usd$, '$usd$' AS label; -- { serverError 62 }\nSELECT 17;",
    );
    expect(afterNumber?.sql).toBe("SELECT 1 AS cost$usd$, '$usd$' AS label;");
    expect(afterNumber?.hint.serverErrors).toEqual([62]);
    const [afterPunct] = splitStatements(
      "SELECT x=cost$usd$, '$usd$' AS label; -- { serverError 62 }\nSELECT 17;",
    );
    expect(afterPunct?.hint.serverErrors).toEqual([62]);
    const [, second] = splitStatements(
      "SELECT 1; -- { serverError SYNTAX_ERROR }\nSELECT 17;",
    );
    expect(second?.sql).toBe("SELECT 17;");
  });

  it("skips adjacent heredocs before reading the trailing hint", () => {
    const [st] = splitStatements(
      "SELECT $$a b$$$$-- { serverError 43 }$$; -- { serverError 62 }\nSELECT 17;",
    );
    expect(st?.sql).toBe("SELECT $$a b$$$$-- { serverError 43 }$$;");
    expect(st?.hint.serverErrors).toEqual([62]);
  });

  it("keeps FORMAT inline data after a Unicode string or a dollar alias", () => {
    for (const select of [
      "SELECT ‘(’ FROM input('s String')",
      "SELECT s FROM input('s String') AS select$x$",
    ]) {
      const insert = `INSERT INTO FUNCTION null('s String') ${select} FORMAT TSV\nx;y`;
      expect(sqls(insert + "\n\nSELECT 17;")).toEqual([insert, "SELECT 17;"]);
    }
  });

  it("reads the statements after inline data with an open quote", () => {
    for (const row of ["it's", 'a "b', "`", "/* x", "$x$"]) {
      const insert = `INSERT INTO t FORMAT TSV\n${row}`;
      expect(sqls(insert + "\n\nSELECT '$x$';\nSELECT 2;")).toEqual([
        insert,
        "SELECT '$x$';",
        "SELECT 2;",
      ]);
    }
  });

  it("does not read the script again for each inline data", () => {
    // ASCII text and text with other characters take other paths in the lexer.
    for (const row of ["it's", "it’s"]) {
      const insert = `INSERT INTO t FORMAT TSV\n${row}\n\n`;
      expect(sqls(insert.repeat(50_000) + "SELECT 1;")).toHaveLength(50_001);
    }
  });

  it("splits statements with more tokens than the reader keeps", () => {
    const values =
      "INSERT INTO t VALUES " +
      Array.from({ length: 2000 }, (_, i) => `(${i})`).join(",") +
      ";";
    const select =
      "SELECT " + Array.from({ length: 2000 }, (_, i) => i).join(", ");
    // The last statement has no `;`: it ends at the end of the text.
    const last = values.slice(0, -1);
    const statements = splitStatements(
      `${values} -- { serverError 62 }\nSELECT 1;;\n${select};\n${last}\n`,
    );
    expect(statements.map((s) => s.sql)).toEqual([
      values,
      "SELECT 1;",
      select + ";",
      last,
    ]);
    expect(statements[0]!.full).toBe(values + " -- { serverError 62 }");
    expect(statements[0]!.hint.serverErrors).toEqual([62]);
  });

  it("splits at a `;` where the reader drops old tokens", () => {
    // The reader drops tokens in blocks of 1,024. These `;` fall on each index
    // around the first block end.
    for (const space of ["", " "]) {
      for (let n = 505; n <= 520; n++) {
        const select = "SELECT " + Array(n).fill("1").join(",") + space + ";";
        expect(sqls(`${select}\nSELECT 2;`)).toEqual([select, "SELECT 2;"]);
      }
    }
  });

  it("takes only the top-level FORMAT clause of an INSERT as inline data", () => {
    for (const first of [
      "SELECT * FROM t FORMAT TSV;",
      "INSERT INTO t SELECT format f FROM s;",
      "INSERT INTO t SELECT * FROM (SELECT * FROM s ORDER BY format x);",
      "INSERT INTO t SELECT * FROM db.format f;",
      "INSERT INTO t SELECT * FROM s, format f;",
      'INSERT INTO t SELECT * FROM format "f" JOIN format "g" USING a;',
      "INSERT INTO format SELECT 3;",
      "INSERT INTO format/**/SELECT 3;",
      "INSERT INTO format FORMAT Values (1);",
      'INSERT INTO t FORMAT "Values" (1);',
    ]) {
      expect(sqls(first + "\nSELECT 2;")).toEqual([first, "SELECT 2;"]);
    }
    for (const first of [
      "INSERT INTO t FORMAT /* c */ TSV",
      "INSERT INTO t FORMAT `TSV`",
      "INSERT INTO t FORMAT “TSV”",
      "INSERT INTO t SELECT x FROM input('x String') AS select FORMAT TSV",
      "INSERT INTO t SELECT x FROM input('x String') AS as FORMAT TSV",
      "INSERT INTO join FORMAT TSV",
      "INSERT INTO db.format FORMAT TSV",
      "INSERT INTO t SELECT as FROM input('as String') ORDER BY from FORMAT TSV",
    ]) {
      const insert = first + "\n1;2";
      expect(sqls(insert + "\n\nSELECT 2;")).toEqual([insert, "SELECT 2;"]);
    }
  });

  it("consumes all semicolons after a statement", () => {
    expect(sqls("SELECT 1;; ;\nSELECT 2;")).toEqual(["SELECT 1;", "SELECT 2;"]);
  });

  it("starts the next statement inside a block comment that goes over the line", () => {
    expect(sqls("SELECT 1; /* a\n b */ SELECT 2;")).toEqual([
      "SELECT 1;",
      "b */ SELECT 2;",
    ]);
  });

  it("does not treat ORDER BY format ASCENDING or DESCENDING as FORMAT inline data", () => {
    expect(
      sqls(
        "INSERT INTO FUNCTION null('n UInt8') SELECT * FROM (SELECT 7 AS format) ORDER BY format DESCENDING;\nSELECT 2;",
      ),
    ).toEqual([
      "INSERT INTO FUNCTION null('n UInt8') SELECT * FROM (SELECT 7 AS format) ORDER BY format DESCENDING;",
      "SELECT 2;",
    ]);
    expect(
      sqls(
        "INSERT INTO FUNCTION null('n UInt8') SELECT * FROM (SELECT 7 AS format) ORDER BY format ASCENDING;\nSELECT 2;",
      ),
    ).toEqual([
      "INSERT INTO FUNCTION null('n UInt8') SELECT * FROM (SELECT 7 AS format) ORDER BY format ASCENDING;",
      "SELECT 2;",
    ]);
  });
});

describe("hints and echo of statements", () => {
  it("reads an error hint after the ;", () => {
    const [st] = splitStatements("SELECT 1; -- { serverError SYNTAX_ERROR }");
    expect(st?.hint.serverErrors).toEqual([62]);
  });

  it("reads an error hint after the last statement without ;", () => {
    // 00161_rounding_functions ends like this.
    const [, st] = splitStatements(
      "SELECT 1;\nSELECT ceil(1, -54212) --{serverError ARGUMENT_OUT_OF_BOUND}\n",
    );
    expect(st?.sql).toBe(
      "SELECT ceil(1, -54212) --{serverError ARGUMENT_OUT_OF_BOUND}",
    );
    expect(st?.hint.serverErrors).toEqual([69]);
  });

  it("ignores an error hint in a leading comment", () => {
    const [st] = splitStatements("-- { serverError 1 }\nSELECT 1;");
    expect(st?.hint.serverErrors).toEqual([]);
  });

  it("does not give the hint of one statement to the next", () => {
    const [a, b] = splitStatements(
      "SELECT 1; -- { serverError 1 }\nSELECT 2;\n",
    );
    expect(a?.hint.serverErrors).toEqual([1]);
    expect(b?.hint.serverErrors).toEqual([]);
  });

  it("turns echo on and off for the following statements", () => {
    const st = splitStatements(
      "SELECT 0;\n-- { echoOn }\nSELECT 1;\nSELECT 2;\n-- { echoOff }\nSELECT 3;",
    );
    expect(st.map((s) => s.echo)).toEqual([false, true, true, false]);
    expect(st[1]?.full).toBe("-- { echoOn }\nSELECT 1;");
  });

  it("echoes the rest of the text for the last statement without ;", () => {
    const st = splitStatements("-- { echo }\nSELECT 1\n\n");
    expect(st[0]?.full).toBe("-- { echo }\nSELECT 1\n\n");
  });
});
