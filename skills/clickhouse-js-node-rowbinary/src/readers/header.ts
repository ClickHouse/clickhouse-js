/**
 * The `RowBinaryWithNamesAndTypes` HEADER: the column names and their type
 * strings the server writes before the row data. Parsing the type strings into
 * readers lives in `compile.ts`; this module is just the wire read.
 */

import type { Cursor } from "./core.js";
import { readUVarint } from "./varint.js";
import { readString } from "./strings.js";

/** Column names and their type strings, in stream order. */
export interface RowBinaryHeader {
  names: string[];
  types: string[];
}

/**
 * Read the `RowBinaryWithNamesAndTypes` header off the cursor: a LEB128 column
 * count, then that many column-name `String`s, then that many type-string
 * `String`s. Leaves the cursor at the first row's bytes.
 */
export function readHeader(state: Cursor): RowBinaryHeader {
  const count = readUVarint(state);
  // Grow the arrays as the strings arrive rather than sizing them from `count`:
  // a short or damaged reply can declare millions of columns, and
  // `new Array(count)` would allocate for all of them before the first name.
  const names: string[] = [];
  for (let i = 0; i < count; i++) names.push(readString(state));
  const types: string[] = [];
  for (let i = 0; i < count; i++) types.push(readString(state));
  return { names, types };
}
