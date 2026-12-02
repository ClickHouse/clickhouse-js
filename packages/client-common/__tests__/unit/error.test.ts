import { describe, it, expect } from "vitest";
import { parseResponseError } from "../../src/error";
import {
  ClickHouseError,
  enhanceStackTrace,
  getCurrentStackTrace,
  parseError,
} from "../../src/index";

describe("parseError", () => {
  it("parses a single line error", () => {
    const message =
      "Code: 62.DB::Exception: Syntax error: failed at position 15 ('unknown_table') (line 1, col 15): unknown_table FORMAT JSON. Expected alias cannot be here. (SYNTAX_ERROR) (version 22.7.1.2484 (official build))";
    const error = parseError(message) as ClickHouseError;

    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe("62");
    expect(error.type).toBe("SYNTAX_ERROR");
    expect(error.message).toBe(
      "Syntax error: failed at position 15 ('unknown_table') (line 1, col 15): unknown_table FORMAT JSON. Expected alias cannot be here.",
    );
  });

  // The message can contain `(UPPERCASE)` groups before the real type: a type
  // name, a token of a syntax error, or NULL. The type is the group before
  // ` (version ...)`.
  it.each([
    {
      name: "a type name in the message",
      text: "Code: 43. DB::Exception: First argument for function tupleElement must be Tuple, Nullable(Tuple), QBit, JSON, Nullable(JSON) or array of these. Actual UInt8: In scope SELECT tupleElement(1, 'a'). (ILLEGAL_TYPE_OF_ARGUMENT) (version 26.10.4.207 (official build))",
      code: "43",
      type: "ILLEGAL_TYPE_OF_ARGUMENT",
      message:
        "First argument for function tupleElement must be Tuple, Nullable(Tuple), QBit, JSON, Nullable(JSON) or array of these. Actual UInt8: In scope SELECT tupleElement(1, 'a').",
    },
    {
      name: "a token of a syntax error",
      text: "Code: 62. DB::Exception: Syntax error: failed at position 38 (TABLE): TABLE y. Expected one of: DISK, VOLUME, SHARD. (SYNTAX_ERROR) (version 26.10.4.207 (official build))",
      code: "62",
      type: "SYNTAX_ERROR",
      message:
        "Syntax error: failed at position 38 (TABLE): TABLE y. Expected one of: DISK, VOLUME, SHARD.",
    },
    {
      name: "(NULL)",
      text: "Code: 62. DB::Exception: Syntax error: failed at position 34 (NULL): NULL. Expected one of: token, end of query. (SYNTAX_ERROR) (version 26.10.4.207 (official build))",
      code: "62",
      type: "SYNTAX_ERROR",
      message:
        "Syntax error: failed at position 34 (NULL): NULL. Expected one of: token, end of query.",
    },
  ])("parses the type after $name", ({ text, code, type, message }) => {
    const error = parseError(text) as ClickHouseError;
    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe(code);
    expect(error.type).toBe(type);
    expect(error.message).toBe(message);
  });

  it("gives the type of the outer exception for a wrapped exception", () => {
    const error = parseError(
      `Code: 636. DB::Exception: The table structure cannot be extracted from a JSONEachRow format file. Error:\nCode: 117. DB::Exception: Duplicate column name found while schema inference: "x". (INCORRECT_DATA) (version 26.10.4.207 (official build)).\nYou can specify the structure manually. (CANNOT_EXTRACT_TABLE_STRUCTURE) (version 26.10.4.207 (official build))\n`,
    ) as ClickHouseError;
    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe("636");
    expect(error.type).toBe("CANNOT_EXTRACT_TABLE_STRUCTURE");
  });

  it.each(["\n", "\r\n"])(
    "keeps the outer code for versionless exceptions separated by %j",
    (newline) => {
      const error = parseError(
        [
          "Code: 636. DB::Exception: Cannot infer structure. Error:",
          "Code: 117. DB::Exception: Unexpected token (TABLE).",
          "Duplicate column (INCORRECT_DATA).",
          "Specify the structure. (CANNOT_EXTRACT_TABLE_STRUCTURE)",
        ].join(newline),
      );
      expect(error).toMatchObject({
        code: "636",
        type: "CANNOT_EXTRACT_TABLE_STRUCTURE",
        message: `Unexpected token (TABLE).${newline}Duplicate column`,
      });
    },
  );

  it("keeps an unmatched exception prefix in a multiline message", () => {
    const message =
      "boom\nCode: 60. DB::Exception: old log text: while executing throwIf.";
    const error = parseError(
      `Code: 395. DB::Exception: ${message} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))`,
    );
    expect(error).toMatchObject({
      code: "395",
      type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
      message,
    });
  });

  // With the setting `stacktrace`, the server adds the stack after the type.
  it("parses the type before a stack trace", () => {
    const error = parseError(
      "Code: 43. DB::Exception: First argument for function tupleElement must be Tuple, Nullable(Tuple), QBit, JSON, Nullable(JSON) or array of these. Actual UInt8: In scope SELECT tupleElement(1, 'a'). (ILLEGAL_TYPE_OF_ARGUMENT), Stack trace (when copying this message, always include the lines below):\n\n0. DB::Exception::Exception(DB::Exception::MessageMasked&&, int, bool) @ 0x000000001604dca4\n1. DB::Exception::Exception(PreformattedMessage&&, int) @ 0x000000000b7c4c90 (version 26.10.4.207 (official build))\n",
    ) as ClickHouseError;
    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe("43");
    expect(error.type).toBe("ILLEGAL_TYPE_OF_ARGUMENT");
    expect(error.message).toBe(
      "First argument for function tupleElement must be Tuple, Nullable(Tuple), QBit, JSON, Nullable(JSON) or array of these. Actual UInt8: In scope SELECT tupleElement(1, 'a').",
    );
  });

  it("keeps a stack trace marker that is part of the message", () => {
    const error = parseError(
      "Code: 395. DB::Exception: bad, Stack trace (not a stack). (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.10.4.207 (official build))",
    ) as ClickHouseError;
    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe("395");
    expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
    expect(error.message).toBe("bad, Stack trace (not a stack).");
  });

  it("gives the outer type of a wrapped exception before a stack trace", () => {
    const error = parseError(
      `Code: 636. DB::Exception: The table structure cannot be extracted from a JSONEachRow format file. Error:\nCode: 117. DB::Exception: Duplicate column name found while schema inference: "x". (INCORRECT_DATA) (version 26.10.4.207 (official build)).\nYou can specify the structure manually. (CANNOT_EXTRACT_TABLE_STRUCTURE), Stack trace (when copying this message, always include the lines below):\n\n0. DB::Exception::Exception(DB::Exception::MessageMasked&&, int, bool) @ 0x000000001604dca4\n`,
    ) as ClickHouseError;
    expect(error.code).toBe("636");
    expect(error.type).toBe("CANNOT_EXTRACT_TABLE_STRUCTURE");
  });

  // The parser must stay fast on a large text without a type at the end of an
  // exception: a regex with backtracking took seconds for this input.
  it("parses a large text in linear time", () => {
    const text =
      "Code: 62. DB::Exception: broken (SYNTAX_ERROR)\n".repeat(20_000) +
      "__exception__";
    const started = performance.now();
    const error = parseError(text) as ClickHouseError;
    expect(performance.now() - started).toBeLessThan(500);
    expect(error.code).toBe("62");
    expect(error.type).toBe("SYNTAX_ERROR");
    expect(error.message).toBe("broken");
  });

  it("returns a plain Error for a text that is not a server error", () => {
    const html = "<html><body>(BAD_GATEWAY) Code: 502</body></html>";
    const error = parseError(html);
    expect(error).not.toBeInstanceOf(ClickHouseError);
    expect(error.message).toBe(html);
  });

  // The server leaves out ` (version ...)` for a request with a `session_id`.
  it("parses the type at the end of a text without a version", () => {
    const error = parseError(
      "Code: 62. DB::Exception: Syntax error: failed at position 38 (TABLE): TABLE y. Expected one of: DISK, VOLUME, SHARD. (SYNTAX_ERROR)\n",
    ) as ClickHouseError;
    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe("62");
    expect(error.type).toBe("SYNTAX_ERROR");
    expect(error.message).toBe(
      "Syntax error: failed at position 38 (TABLE): TABLE y. Expected one of: DISK, VOLUME, SHARD.",
    );
  });

  it("takes the first (TYPE) group when the type is not at the end", () => {
    const error = parseError(
      "1\n2\nCode: 62. DB::Exception: Syntax error. (SYNTAX_ERROR)\n__exception__",
    ) as ClickHouseError;
    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.type).toBe("SYNTAX_ERROR");
    expect(error.message).toBe("Syntax error.");
  });

  // The message can have user text, for example from `throwIf`, and that text
  // can look like the markers of the server. These texts have the shape of the
  // texts of a ClickHouse 26.11 server.
  describe("a message with text that looks like a server marker", () => {
    const fullMessage = (userText: string) =>
      `${userText}: while executing 'FUNCTION throwIf(1_UInt8 :: 1, '${userText}'_String :: 2) -> throwIf(1_UInt8, '${userText}'_String) UInt8 : 3'.`;

    it("keeps the message after a (TYPE) group with a version that is not the server's", () => {
      const userText = "see (FOO_BAR) (version 1) here";
      const error = parseError(
        `Code: 395. DB::Exception: ${fullMessage(userText)} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))\n`,
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("395");
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(fullMessage(userText));
    });

    it("keeps the message after such a group without a version (session_id)", () => {
      const userText = "a (FOO_BAR) (version 1) b";
      const error = parseError(
        `Code: 395. DB::Exception: ${fullMessage(userText)} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)\n`,
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(fullMessage(userText));
    });

    // With the setting `stacktrace`, the server sends the full message.
    // Without it, the server cuts its message at `, Stack trace` itself.
    it("gives the real type when a (TYPE) group comes before a stack trace text of the user", () => {
      const userText = "x (ABC), Stack trace (y)";
      const error = parseError(
        `Code: 395. DB::Exception: ${fullMessage(userText)} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))\n`,
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(fullMessage(userText));
    });

    it("gives a ClickHouseError when a (2) group comes before a stack trace text of the user", () => {
      const userText = "x (2), Stack trace (y)";
      const error = parseError(
        `Code: 395. DB::Exception: ${fullMessage(userText)} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))\n`,
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("395");
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(fullMessage(userText));
    });

    // A robustness test: the server adds no stack trace when the message has
    // `Stack trace` text.
    it("cuts at the real stack trace after a stack trace text of the user", () => {
      const error = parseError(
        "Code: 60. DB::Exception: Unknown table expression identifier 't (ABC), Stack trace (y)'. (UNKNOWN_TABLE), Stack trace (when copying this message, always include the lines below):\n\n0. DB::Exception::Exception(DB::Exception::MessageMasked&&, int, bool) @ 0x000000001604dca4\n1. DB::Exception::Exception(PreformattedMessage&&, int) @ 0x000000000b7c4c90 (version 26.10.4.207 (official build))\n",
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("60");
      expect(error.type).toBe("UNKNOWN_TABLE");
      expect(error.message).toBe(
        "Unknown table expression identifier 't (ABC), Stack trace (y)'.",
      );
    });

    it("does not cut at the stack trace sentence after a group that cannot be a type", () => {
      const userText =
        "x (2), Stack trace (when copying this message, always include the lines below):";
      const error = parseError(
        `Code: 395. DB::Exception: ${userText} y. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))\n`,
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("395");
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(`${userText} y.`);
    });

    it("keeps the message after a group with a version of fewer than four numbers", () => {
      const userText = "see (FOO_BAR) (version 1.2) here";
      const error = parseError(
        `Code: 395. DB::Exception: ${fullMessage(userText)} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))\n`,
      ) as ClickHouseError;
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(fullMessage(userText));
    });

    it("gives the real type when the user text has the full stack trace sentence", () => {
      const userText =
        "x (ABC), Stack trace (when copying this message, always include the lines below): z";
      const error = parseError(
        `Code: 395. DB::Exception: ${fullMessage(userText)} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))\n`,
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(fullMessage(userText));
    });

    it("gives a ClickHouseError when the message starts with a group and the full stack trace sentence", () => {
      const userText =
        "(ABC), Stack trace (when copying this message, always include the lines below): z";
      const error = parseError(
        `Code: 395. DB::Exception: ${fullMessage(userText)} (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)\n`,
      ) as ClickHouseError;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("395");
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe(fullMessage(userText));
    });

    it("keeps a message that the server cut at its own stack trace text", () => {
      const error = parseError(
        "Code: 395. DB::Exception: x (ABC),. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))\n",
      ) as ClickHouseError;
      expect(error.type).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
      expect(error.message).toBe("x (ABC),.");
    });
  });

  it("removes all the whitespace before the type from the message", () => {
    const error = parseError(
      "Code: 1. DB::Exception: line one.\n\t  (SOME_ERROR) (version 26.11.1.312 (official build))",
    ) as ClickHouseError;
    expect(error.type).toBe("SOME_ERROR");
    expect(error.message).toBe("line one.");
  });

  describe("an exception after result rows", () => {
    const row =
      "Code: 60. DB::Exception: Unknown table. (UNKNOWN_TABLE) (version 26.11.1.312 (official build))";
    const failure =
      'Code: 395. DB::Exception: failed at "x". (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.312 (official build))';
    it.each([
      ["JSONEachRow", JSON.stringify({ exception: row, n: 1 }), failure],
      ["JSONCompactEachRow", JSON.stringify([row]), failure],
      [
        "partial JSON document",
        `{"data":[\n{"msg":${JSON.stringify(row)}},`,
        failure,
      ],
      ["TabSeparated", `Error: 404 from upstream\t0\n${row}\t1`, failure],
      ["CSV", `"${row}",0`, failure],
      [
        "row with the same code",
        failure.replace('failed at "x"', "old failure"),
        failure,
      ],
      [
        "JSON exception row",
        JSON.stringify({ exception: row }),
        JSON.stringify({ exception: failure }),
      ],
      [
        "compact JSON exception row",
        JSON.stringify([row]),
        JSON.stringify([failure]),
      ],
    ])("reads the final exception for %s", (_, rows, exception) => {
      const error = parseError(`${rows}\n${exception}\n`);
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error).toMatchObject({
        code: "395",
        type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
        message: 'failed at "x".',
      });
    });

    it("uses the response header to distinguish an incomplete error row from a multiline message", () => {
      const body = `Code: 60. DB::Exception: missing type\n${failure}`;
      expect(parseResponseError(body, "395")).toMatchObject({
        code: "395",
        message: 'failed at "x".',
      });
      expect(parseResponseError(body, "60")).toMatchObject({
        code: "60",
        message: 'missing type\nCode: 395. DB::Exception: failed at "x".',
      });
    });

    it("keeps the outer code when rows precede a multiline wrapped exception", () => {
      const error = parseError(
        `${row}\nCode: 636. DB::Exception: Cannot infer structure. Error:\n${failure}.\nSpecify the structure. (CANNOT_EXTRACT_TABLE_STRUCTURE) (version 26.11.1.312 (official build))\n`,
      );
      expect(error).toMatchObject({
        code: "636",
        type: "CANNOT_EXTRACT_TABLE_STRUCTURE",
        message: 'failed at "x".',
      });
    });
  });

  // With a JSON-family output format, the server may report an error through
  // that format: on 24.8 for every error, on later versions for an error raised
  // while the result is written. These are the response shapes seen for each
  // format, possibly after other rows (column names, types, data).
  describe("unwraps an error returned through a JSON format", () => {
    const text = `Code: 62. DB::Exception: Syntax error: failed at position 8 ('a"b'): a"b. (SYNTAX_ERROR) (version 24.8.14.39 (official build))`;
    const quoted = JSON.stringify(text);
    it.each([
      ["JSONEachRow", `{"exception": ${quoted}}\n`],
      ["compact JSONEachRow", `{"exception":${quoted}}`],
      [
        "JSONEachRow, after data rows",
        `{"n":0,"exception":"not an error"}\n{"n":1,"exception":"not an error"}\n{"exception": ${quoted}}\n`,
      ],
      [
        "JSON / JSONCompact / JSONStrings",
        `{\n\t"meta":\n\t[\n\n\t],\n\n\t"data":\n\t[\n\n\t],\n\n\t"rows": 0,\n\n\t"exception": ${quoted}\n}\n`,
      ],
      [
        "JSONCompact, after data rows",
        `{"meta":[{"name":"exception","type":"String"}],"data":[["not an error"]],"rows":1,"exception":${quoted}}`,
      ],
      ["JSONObjectEachRow", `{\n\t"exception": ${quoted}\n}\n`],
      ["JSONCompactEachRow", `[${quoted}]\n`],
      [
        "JSONCompactEachRow, after data rows",
        `[0, "not an error"]\n["not an error"]\n[${quoted}]\n`,
      ],
      // the column names come before the exception (24.8 and later)
      ["JSONCompactEachRowWithNames", `["n", "exception"]\n[${quoted}]\n`],
      [
        "JSONCompactEachRowWithNamesAndTypes",
        `["n", "exception"]\n["UInt64", "UInt8"]\n[${quoted}]\n`,
      ],
      ["JSONCompactEachRowWithNames (24.8, empty names)", `[]\n[${quoted}]\n`],
      // 24.8 wraps the exception in a row; later versions write it at the top level
      ["JSONEachRowWithProgress (24.8)", `{"row":{"exception": ${quoted}}}\n`],
      [
        "JSONEachRowWithProgress",
        `{"meta":[{"name":"n","type":"UInt64"}]}\n{"row":{"n":0}}\n{"exception":${quoted}}\n`,
      ],
    ])("%s", (_, body) => {
      const error = parseError(body) as ClickHouseError;

      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("62");
      expect(error.type).toBe("SYNTAX_ERROR");
      expect(error.message).toBe(
        `Syntax error: failed at position 8 ('a"b'): a"b.`,
      );
    });
  });

  it.each([
    ["a malformed JSON error", `{"exception": "Code: 62. DB::Exception: oops`],
    [
      "a data value in a column named exception",
      `{"exception":"not an error"}\n`,
    ],
    ["a one-column data row", `["not an error"]\n`],
    [
      "a data row wrapped in a row key",
      `{"row":{"exception":"not an error"}}\n`,
    ],
  ])("keeps %s as is", (_, body) => {
    const error = parseError(body);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ClickHouseError);
    expect(error.message).toBe(body);
  });

  it("parses a multiline error", () => {
    const message = `Code: 62.DB::Exception: Syntax error: failed at position 15 ('unknown_table') (line 1, col 15): unknown_table
    FORMAT JSON. Expected alias cannot be here. (SYNTAX_ERROR) (version 22.7.1.2484 (official build))`;
    const error = parseError(message) as ClickHouseError;

    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe("62");
    expect(error.type).toBe("SYNTAX_ERROR");
    expect(error.message).toBe(
      `Syntax error: failed at position 15 ('unknown_table') (line 1, col 15): unknown_table
    FORMAT JSON. Expected alias cannot be here.`,
    );
  });

  it("should handle replica message corner case", () => {
    const message =
      "Code: 285. DB::Exception: Number of alive replicas (2) is less than requested quorum (3). (TOO_FEW_LIVE_REPLICAS) (version 22.8.1.11291 (official build))";
    const error = parseError(message) as ClickHouseError;

    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error.code).toBe("285");
    expect(error.type).toBe("TOO_FEW_LIVE_REPLICAS");
    expect(error.message).toBe(
      "Number of alive replicas (2) is less than requested quorum (3).",
    );
  });

  describe("error codes with numbers", () => {
    it("should work with S3_ERROR", () => {
      const message =
        "Code: 499. DB::Exception: Could not list objects in bucket my-bucket with prefix my-organization, S3 exception: Some S3 error, message: Could not list objects. (S3_ERROR) (version 22.8.1.11291 (official build))";
      const error = parseError(message) as ClickHouseError;

      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("499");
      expect(error.type).toBe("S3_ERROR");
      expect(error.message).toBe(
        "Could not list objects in bucket my-bucket with prefix my-organization, S3 exception: Some S3 error, message: Could not list objects.",
      );
    });

    it("should work with BZIP2_STREAM_DECODER_FAILED", () => {
      const message =
        "Code: 594. DB::Exception: bzip2 stream encoder init failed: error code: 42 (BZIP2_STREAM_DECODER_FAILED) (version 22.8.1.11291 (official build))";
      const error = parseError(message) as ClickHouseError;

      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("594");
      expect(error.type).toBe("BZIP2_STREAM_DECODER_FAILED");
      expect(error.message).toBe(
        "bzip2 stream encoder init failed: error code: 42",
      );
    });

    it("should work with LZ4_ENCODER_FAILED", () => {
      const message =
        "Code: 617. DB::Exception: creation of LZ4 compression context failed. LZ4F version: 1.9.3 (LZ4_ENCODER_FAILED) (version 22.8.1.11291 (official build))";
      const error = parseError(message) as ClickHouseError;

      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("617");
      expect(error.type).toBe("LZ4_ENCODER_FAILED");
      expect(error.message).toBe(
        "creation of LZ4 compression context failed. LZ4F version: 1.9.3",
      );
    });
  });

  describe("getCurrentStackTrace", () => {
    it("should trim the stack trace as expected", async () => {
      const currentStack = getCurrentStackTrace();
      expect(currentStack.split("\n").length).toBeGreaterThanOrEqual(3);
      expect(currentStack).not.toContain(getCurrentStackTrace.name);
      expect(currentStack).not.toContain("Error:");
      expect(currentStack).not.toContain("UserContext");
      expect(currentStack).not.toContain("error.test.ts");
    });
  });

  describe("enhanceStackTrace", () => {
    it("should no-op on an empty error or stack trace", async () => {
      const err = new Error("test error");
      err.stack = undefined;

      const result1 = enhanceStackTrace(err, "ignored");
      expect(result1.stack).toBeUndefined();
      expect(result1.message).toBe("test error");

      err.stack = "";
      const result2 = enhanceStackTrace(err, "ignored");
      expect(result2.stack).toBe("");
      expect(result2.message).toBe("test error");
    });

    it("should enhance the stack trace of an error", () => {
      const err = new Error("test error");
      err.stack = "foo\n";
      const stackTrace = "bar\n";
      const enhancedError = enhanceStackTrace(err, stackTrace);

      expect(enhancedError.stack).toContain("foo\nbar\n");
      expect(enhancedError.message).toBe("test error");
    });
  });

  describe("Cluster mode errors", () => {
    it("should work with TABLE_ALREADY_EXISTS", async () => {
      const message =
        "Code: 57. DB::Exception: There was an error on [clickhouse2:9000]: Code: 57. DB::Exception: Table default.command_test_2a751694160745f5aebe586c90b27515 already exists. (TABLE_ALREADY_EXISTS) (version 22.6.5.22 (official build)). (TABLE_ALREADY_EXISTS) (version 22.6.5.22 (official build))";
      const error = parseError(message) as ClickHouseError;

      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error.code).toBe("57");
      expect(error.type).toBe("TABLE_ALREADY_EXISTS");
      expect(error.message).toBe(
        "Table default.command_test_2a751694160745f5aebe586c90b27515 already exists.",
      );
    });
  });
});
