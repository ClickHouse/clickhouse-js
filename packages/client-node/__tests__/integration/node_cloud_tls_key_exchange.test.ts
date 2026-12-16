import { describe, it, expect } from "vitest";
import * as DiagnosticsChannel from "node:diagnostics_channel";
import type { ClientRequest } from "node:http";
import { TLSSocket } from "node:tls";
import { createTestClient } from "@test/utils/client";
import { TestEnv, isOnEnv } from "@test/utils/test_env";

// The client does not set the TLS groups: it offers the default groups of the
// OpenSSL that Node.js links. OpenSSL 3.5 is the first release that supports
// the hybrid post-quantum group X25519MLKEM768.
function isMLKEMSupported(): boolean {
  const [major = 0, minor = 0] = (process.versions.openssl ?? "")
    .split(".")
    .map((part) => parseInt(part, 10));
  return major > 3 || (major === 3 && minor >= 5);
}

describe.skipIf(!isOnEnv(TestEnv.Cloud))(
  "[Node.js] Cloud TLS key exchange",
  () => {
    // No retry: a retry could pass after a classical handshake.
    it(
      "should use TLS 1.3 and X25519MLKEM768 with the default TLS settings",
      { retry: 0 },
      async ({ skip }) => {
        if (!isMLKEMSupported()) {
          skip(
            `X25519MLKEM768 needs OpenSSL 3.5 or later, found OpenSSL ${process.versions.openssl}`,
          );
          return;
        }

        // The socket of each HTTP response while the client pings (no other
        // request runs in this test file then).
        const handshakes: { protocol: string | null; key: object | null }[] =
          [];
        const onResponse = (message: unknown) => {
          // SAFETY: the Node.js docs give { request, response } as the
          // message of http.client.response.finish
          const { request } = message as { request: ClientRequest };
          const socket = request.socket;
          const tls = socket instanceof TLSSocket;
          handshakes.push({
            protocol: tls ? socket.getProtocol() : null,
            key: tls ? socket.getEphemeralKeyInfo() : null,
          });
        };

        const client = createTestClient();
        DiagnosticsChannel.subscribe("http.client.response.finish", onResponse);
        try {
          const result = await client.ping();
          if (!result.success) {
            // Only the code: the message of a TLS error can name Cloud hosts.
            const error: NodeJS.ErrnoException = result.error;
            expect.fail(`The ping failed: ${error.code ?? error.name}`);
          }
        } finally {
          DiagnosticsChannel.unsubscribe(
            "http.client.response.finish",
            onResponse,
          );
          await client.close();
        }

        expect(handshakes.length).toBeGreaterThan(0);
        for (const { protocol, key } of handshakes) {
          expect(protocol).toBe("TLSv1.3");
          // Some Node.js releases (for example, 22) give no group name for a
          // hybrid key exchange: getEphemeralKeyInfo() returns {}.
          if (key !== null && Object.keys(key).length === 0) {
            skip(
              `Node.js ${process.version} does not report the TLS group of a hybrid key exchange`,
            );
            return;
          }
          expect(key).toMatchObject({ name: "X25519MLKEM768" });
        }
      },
    );
  },
);
