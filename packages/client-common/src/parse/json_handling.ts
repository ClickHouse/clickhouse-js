export interface JSONHandling {
  /**
   * Custom parser for JSON strings
   *
   * @param input stringified JSON
   * @default JSON.parse // See {@link JSON.parse}
   * @returns parsed object
   */
  parse: <T>(input: string) => T;
  /**
   * Custom stringifier for JSON objects.
   *
   * The default stringifier encodes the non-finite numbers `NaN`, `Infinity`
   * and `-Infinity` as the strings `"NaN"`, `"Infinity"` and `"-Infinity"`.
   * ClickHouse reads these strings into `Float32`, `Float64`, `Nullable(...)`
   * and `Array(...)` columns as `nan`, `inf` and `-inf`. `JSON.stringify`
   * encodes them as `null` instead, which the server stores as the column
   * default or as `NULL`.
   *
   * @param input any JSON-compatible object
   * @default stringifyJSON // See {@link stringifyJSON}
   * @returns stringified JSON
   */
  stringify: <T = any>(input: T) => string; // T is any because it can LITERALLY be anything
}

function stringifyJSON(input: unknown): string {
  return JSON.stringify(input, (_key, value: unknown) =>
    typeof value === "number" && !Number.isFinite(value)
      ? String(value)
      : value,
  );
}

export const defaultJSONHandling: JSONHandling = {
  parse: JSON.parse,
  stringify: stringifyJSON,
};
