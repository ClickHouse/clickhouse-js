import { type Writer, Sink } from "./core.js";
import { type ScaledTicks, type Seconds } from "../readers/time.js";
import { writeInt32, writeInt64 } from "./integers.js";

/**
 * Write a `Time`: 4-byte signed `Int32` seconds-of-day. The inverse of `readTime`;
 * pair with {@link parseTime} to start from an "[-]HH:MM:SS" string.
 *
 * PRECONDITION: an integer in the `Time` range, -3599999 … 3599999
 * (±999:59:59). Not range-checked (as elsewhere). The server does not reject an
 * out-of-range value either: it wraps modulo 2^32 into a different valid
 * `Time`, so the insert succeeds with the wrong value.
 */
export function writeTime(sink: Sink, value: Seconds): void {
  writeInt32(sink, value);
}

/**
 * Write a `Time64(P)`: 8-byte signed `Int64` count of `10^-P`-second ticks, from
 * a {@link ScaledTicks} `[ticks, precision]`. The inverse of `readTime64`; the
 * precision lives in the type, so only `ticks` is written. Pair with
 * {@link parseTime64} to start from a string.
 */
export const writeTime64: Writer<ScaledTicks> = (sink, [ticks]) =>
  writeInt64(sink, ticks);

/** "[-]H:MM:SS" with up to three hour digits, so at most ±999:59:59. */
const TIME_PATTERN = /^(-?)(\d{1,3}):([0-5]\d):([0-5]\d)$/;

/**
 * Parse an "[-]HH:MM:SS" string into signed seconds-of-day — the inverse of
 * `formatTime`. The hour field may exceed two digits (range ±999:59:59).
 * Throws a `RangeError` for a malformed string or a time outside that range,
 * which {@link writeTime} would otherwise wrap into a different `Time`.
 */
export function parseTime(text: string): Seconds {
  const match = TIME_PATTERN.exec(text);
  if (match === null) {
    throw new RangeError(
      `Invalid Time "${text}": expected [-]HH:MM:SS within ±999:59:59`,
    );
  }
  const [, sign, hh, mm, ss] = match;
  const seconds = Number(hh) * 3600 + Number(mm) * 60 + Number(ss);
  return sign === "-" ? -seconds : seconds;
}

/**
 * Parse an "[-]HH:MM:SS[.fff]" string into a {@link ScaledTicks} at the given
 * `precision` — the inverse of `formatTime64`. A shorter fraction is right-padded
 * with zeros to `precision`; a longer one is truncated.
 */
export function parseTime64(text: string, precision: number): ScaledTicks {
  const neg = text.startsWith("-");
  const body = neg ? text.slice(1) : text;
  const dot = body.indexOf(".");
  const timePart = dot < 0 ? body : body.slice(0, dot);
  const fracPart = dot < 0 ? "" : body.slice(dot + 1);
  const [hh, mm, ss] = timePart.split(":");
  const scale = 10n ** BigInt(precision);
  const wholeSeconds =
    BigInt(Number(hh) * 3600 + Number(mm) * 60 + Number(ss)) * scale;
  const frac = BigInt(
    (fracPart + "0".repeat(precision)).slice(0, precision) || "0",
  );
  const ticks = wholeSeconds + frac;
  return [neg ? -ticks : ticks, precision];
}
