import type { Reader } from "./core.js";

/** Keep schema field order separate from JavaScript object key order. */
export function readTupleNamedInOrder(
  readers: Readonly<Record<string, Reader<unknown>>>,
  names: readonly string[],
): Reader<Record<string, unknown>> {
  const positions = new Map(names.map((name, index) => [name, index]));
  const keys = Object.keys(readers).sort(
    (left, right) => positions.get(left)! - positions.get(right)!,
  );
  return (state) => {
    const out: Record<string, unknown> = {};
    for (const key of keys) out[key] = readers[key]!(state);
    return out;
  };
}
