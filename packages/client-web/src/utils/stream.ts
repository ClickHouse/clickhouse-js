// See https://github.com/v8/v8/commit/ea56bf5513d0cbd2a35a9035c5c2996272b8b728
const MaxStringLength = Math.pow(2, 29) - 24;

export function isStream(obj: any): obj is ReadableStream {
  return (
    obj !== null && obj !== undefined && typeof obj.pipeThrough === "function"
  );
}

export async function getAsText(stream: ReadableStream): Promise<string> {
  const reader = stream.getReader();
  try {
    return await readAsText(reader);
  } finally {
    reader.releaseLock();
  }
}

export async function readAsText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  let text = "";

  const textDecoder = new TextDecoder();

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
