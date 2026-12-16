import { describe, it, expect, afterEach } from "vitest";
import { once } from "node:events";
import * as fs from "node:fs";
import Https from "node:https";
import type { AddressInfo } from "node:net";
import { createClient, type ClickHouseClient } from "../../src";

// A self-signed certificate for localhost and 127.0.0.1. To make a new one:
// openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
//   -days 36500 -subj "/CN=localhost" \
//   -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
//   -keyout localhost.key -out localhost.crt
const certsPath = "packages/client-node/__tests__/fixtures";
const cert = fs.readFileSync(`${certsPath}/localhost.crt`);
const key = fs.readFileSync(`${certsPath}/localhost.key`);

// The client does not set the TLS groups: it offers the default groups of the
// OpenSSL that Node.js links. OpenSSL 3.5 is the first release that supports
// the hybrid post-quantum group X25519MLKEM768 (Node.js 22.20+ and 24.5+).
// Bun links BoringSSL and reports the fixed OpenSSL version 1.1.0, so the
// test also skips on Bun.
function noHybridGroupReason(): string | undefined {
  const openssl = process.versions.openssl ?? "";
  const [major = 0, minor = 0] = openssl
    .split(".")
    .map((part) => parseInt(part, 10));
  if (major > 3 || (major === 3 && minor >= 5)) {
    return undefined;
  }
  const runtime =
    process.versions.bun !== undefined
      ? `Bun ${process.versions.bun}`
      : `Node.js ${process.versions.node}`;
  return `X25519MLKEM768 needs OpenSSL 3.5 or later, found OpenSSL ${openssl} (${runtime})`;
}

describe("[Node.js] TLS 1.3 key exchange", () => {
  let server: Https.Server | undefined;
  let client: ClickHouseClient | undefined;

  afterEach(async () => {
    const c = client;
    const s = server;
    client = undefined;
    server = undefined;
    try {
      await c?.close();
    } finally {
      if (s !== undefined) {
        await new Promise<void>((resolve, reject) =>
          s.close((err) => (err ? reject(err) : resolve())),
        );
      }
    }
  });

  // Node.js 22 cannot report the negotiated hybrid group
  // (getEphemeralKeyInfo() returns {}). So the server accepts only TLS 1.3 and
  // X25519MLKEM768, and the handshake completes only if the client uses it.
  it("should use X25519MLKEM768 with a server that accepts only this group", async (ctx) => {
    const reason = noHybridGroupReason();
    ctx.skip(reason !== undefined, reason);
    const s = Https.createServer(
      {
        cert,
        key,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ecdhCurve: "X25519MLKEM768",
      },
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain; charset=UTF-8" });
        res.end("Ok.\n");
      },
    );
    s.listen(0, "127.0.0.1");
    // once() rejects if the server emits "error" (a failed bind) first.
    await once(s, "listening");
    server = s;
    // SAFETY: the server listens on a TCP address, so address() is an AddressInfo
    const { port } = s.address() as AddressInfo;
    client = createClient({
      url: `https://127.0.0.1:${port}`,
      tls: { ca_cert: cert },
    });
    expect(await client.ping()).toEqual({ success: true });
  });
});
