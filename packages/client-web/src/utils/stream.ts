// See https://github.com/v8/v8/commit/ea56bf5513d0cbd2a35a9035c5c2996272b8b728
const MaxStringLength = Math.pow(2, 29) - 24;

export function isStream(obj: any): obj is ReadableStream {
  return (
    obj !== null && obj !== undefined && typeof obj.pipeThrough === "function"
  );
}

export async function getAsText(stream: ReadableStream): Promise<string> {
  let text = "";

  // Keep a U+FEFF at the start of the response: the server sent it.
  const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const reader = stream.getReader();

  while (true) {
    const { done, value } = await reader.read();
    const decoded = textDecoder.decode(value, { stream: true });
    if (decoded.length + text.length > MaxStringLength) {
      // The error message is crafted to be similar to the one thrown by Node's implementation.
      // A simple try/catch block around the concatenation of the decoded chunk would not work
      // as different browsers throw profoundly different errors including "out of memory"
      // in tests. Somehow using manual length checks seems to be the only way to reliably
      // detect this condition across browsers.
      // Also, Vitest crashes while running the try/catch implementatioin in Firefox.
      throw new Error(
        "The response length exceeds the maximum allowed size of V8 String: " +
          `${MaxStringLength}; consider limiting the amount of requested rows.`,
      );
    }
    text += decoded;
    if (done) break;
  }

  // flush unfinished multi-byte characters
  const decoded = textDecoder.decode();
  if (decoded.length + text.length > MaxStringLength) {
    throw new Error(
      "The response length exceeds the maximum allowed size of V8 String: " +
        `${MaxStringLength}; consider limiting the amount of requested rows.`,
    );
  }
  text += decoded;

  return text;
}

/**
 * Removes one U+FEFF at the start of a JSON text before it is parsed. A JSON
 * text cannot start with U+FEFF, and ClickHouse writes none before JSON, but a
 * proxy can add a byte order mark (RFC 8259, section 8.1: a parser may ignore
 * it). `text()` and `Row.text` keep the U+FEFF.
 */
export function withoutLeadingBOM(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
