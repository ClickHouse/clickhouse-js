export class TupleParam {
  readonly values: readonly unknown[];
  constructor(values: readonly unknown[]) {
    this.values = values;
  }
}

export function formatQueryParams({
  value,
  wrapStringInQuotes,
  printNullAsKeyword,
}: FormatQueryParamsOptions): string {
  return formatQueryParamsInternal({
    value,
    wrapStringInQuotes,
    printNullAsKeyword,
    isInArrayOrTuple: false,
  });
}

function formatQueryParamsInternal({
  value,
  wrapStringInQuotes,
  printNullAsKeyword,
  isInArrayOrTuple,
}: FormatQueryParamsOptions & { isInArrayOrTuple: boolean }): string {
  if (value === null || value === undefined) {
    if (printNullAsKeyword) return "NULL";
    return "\\N";
  }
  if (Number.isNaN(value)) return "nan";
  if (value === Number.POSITIVE_INFINITY) return "+inf";
  if (value === Number.NEGATIVE_INFINITY) return "-inf";

  if (typeof value === "number" || typeof value === "bigint")
    return String(value);
  if (typeof value === "boolean") {
    if (isInArrayOrTuple) {
      return value ? "TRUE" : "FALSE";
    }
    return value ? "1" : "0";
  }
  if (typeof value === "string") {
    return formatStringParam(value, wrapStringInQuotes);
  }

  // A Buffer is a Uint8Array: its bytes are the text of a String parameter.
  if (value instanceof Uint8Array) {
    let text: string;
    try {
      text = utf8Decoder.decode(value);
    } catch {
      throw new Error(
        "Unsupported value in query parameters: a Uint8Array or Buffer that is not valid UTF-8.",
      );
    }
    return formatStringParam(text, wrapStringInQuotes);
  }

  if (value instanceof URL) {
    return formatStringParam(value.href, wrapStringInQuotes);
  }

  // A Set or another typed array (Int32Array, Float64Array, ...) is sent as an array.
  if (
    Array.isArray(value) ||
    value instanceof Set ||
    (ArrayBuffer.isView(value) && !(value instanceof DataView))
  ) {
    return `[${Array.from(value as Iterable<unknown>)
      .map((v) =>
        formatQueryParamsInternal({
          value: v,
          wrapStringInQuotes: true,
          printNullAsKeyword: true,
          isInArrayOrTuple: true,
        }),
      )
      .join(",")}]`;
  }

  if (value instanceof Date) {
    if (isInArrayOrTuple) {
      // Inside a container each element is parsed by the element type's own
      // parser: Array(Date)/Array(Date32) reject a bare Unix timestamp and only
      // accept a quoted date string. A quoted UTC 'YYYY-MM-DD' is the single
      // representation accepted by every temporal element type (Date, Date32,
      // DateTime, DateTime64).
      return `'${value.toISOString().slice(0, 10)}'`;
    }
    // The ClickHouse server parses numbers as time-zone-agnostic Unix timestamps
    const unixTimestamp = Math.floor(value.getTime() / 1000)
      .toString()
      .padStart(10, "0");
    const milliseconds = value.getUTCMilliseconds();
    return milliseconds === 0
      ? unixTimestamp
      : `${unixTimestamp}.${milliseconds.toString().padStart(3, "0")}`;
  }

  // (42,'foo',NULL)
  if (value instanceof TupleParam) {
    return `(${value.values
      .map((v) =>
        formatQueryParamsInternal({
          value: v,
          wrapStringInQuotes: true,
          printNullAsKeyword: true,
          isInArrayOrTuple: true,
        }),
      )
      .join(",")})`;
  }

  if (value instanceof Map) {
    return formatObjectLikeParam(value.entries());
  }

  // This is only useful for simple maps where the keys are strings
  if (typeof value === "object") {
    return formatObjectLikeParam(Object.entries(value));
  }

  throw new Error(`Unsupported value in query parameters: [${value}].`);
}

function formatStringParam(
  value: string,
  wrapStringInQuotes: boolean | undefined,
): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    switch (value.charCodeAt(i)) {
      case TabASCII:
        result += "\\t";
        break;
      case NewlineASCII:
        result += "\\n";
        break;
      case CarriageReturnASCII:
        result += "\\r";
        break;
      case SingleQuoteASCII:
        result += `\\'`;
        break;
      case BackslashASCII:
        result += "\\\\";
        break;
      default:
        result += value[i];
    }
  }
  return wrapStringInQuotes ? `'${result}'` : result;
}

// {'key1':'value1',42:'value2'}
function formatObjectLikeParam(
  entries: [unknown, unknown][] | MapIterator<[unknown, unknown]>,
): string {
  const formatted: string[] = [];
  for (const [key, val] of entries) {
    formatted.push(
      `${formatQueryParamsInternal({
        value: key,
        wrapStringInQuotes: true,
        printNullAsKeyword: true,
        isInArrayOrTuple: true,
      })}:${formatQueryParamsInternal({
        value: val,
        wrapStringInQuotes: true,
        printNullAsKeyword: true,
        isInArrayOrTuple: true,
      })}`,
    );
  }
  return `{${formatted.join(",")}}`;
}

interface FormatQueryParamsOptions {
  value: unknown;
  wrapStringInQuotes?: boolean;
  // For tuples/arrays, it is required to print NULL instead of \N
  printNullAsKeyword?: boolean;
}

// ignoreBOM keeps a leading U+FEFF, as the same text passed as a string would.
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const TabASCII = 9;
const NewlineASCII = 10;
const CarriageReturnASCII = 13;
const SingleQuoteASCII = 39;
const BackslashASCII = 92;
