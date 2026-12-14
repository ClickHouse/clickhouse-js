import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as DiagnosticsChannel from "node:diagnostics_channel";
import type Http from "node:http";
import Https from "node:https";
import type Tls from "node:tls";
import {
  ClickHouseLogLevel,
  createClient,
  type ClickHouseClient,
  type PingResult,
} from "@clickhouse/client";
import { EnvKeys, getFromEnv } from "@test/utils/env";
import { TestEnv, isOnEnv } from "@test/utils/test_env";

// Checks that the client completes a TLS 1.3 handshake with ClickHouse Cloud,
// with its default TLS settings, and logs the key exchange group.
//
// The client does not set the TLS groups: Node.js offers the default groups
// of the OpenSSL that it links. OpenSSL 3.5 is the first release with the
// hybrid post-quantum group X25519MLKEM768 (Node.js 22.20+, 24.5+ and 26).
// Cloud is still rolling out this group, so a classical handshake passes,
// unless strict mode is on: with CH_EXPECT_HYBRID_KEX=1, the test fails
// unless the handshake is hybrid.
//
// Each connection logs one line, with the same keys in each ClickHouse client:
//   PQ-TLS protocol=https tls=<version> group=<group> hybrid_support=<yes|no:<reason>>
//     stack=<Node.js and OpenSSL versions> cloud=<provider>/<region> strict=<0|1>
// Node.js has no API that gives the hybrid group: getEphemeralKeyInfo() gives
// the name of a classical group (X25519, prime256v1), and an empty object for
// a hybrid group. Thus the line shows group=unknown for a hybrid handshake.
// The messages of this test never show the host name or the credentials.

const HybridGroup = "X25519MLKEM768";

const strict = process.env["CH_EXPECT_HYBRID_KEX"] === "1";

// Bun links BoringSSL and reports the fixed OpenSSL version 1.1.0, so this
// check also gives "no" on Bun.
function hybridSupport(): string {
  const version = process.versions.openssl ?? "";
  const [major = 0, minor = 0] = version
    .split(".")
    .map((part) => parseInt(part, 10));
  if (major > 3 || (major === 3 && minor >= 5)) {
    return "yes";
  }
  return `no:OpenSSL-${version || "unknown"}-before-3.5`;
}

// The host names of Cloud services are <id>.<region>.<provider>.clickhouse.cloud.
function cloudOf(host: string): string {
  const match = /^[^.]+\.([a-z0-9-]+)\.([a-z0-9-]+)\.clickhouse\.cloud$/i.exec(
    host,
  );
  return match ? `${match[2]}/${match[1]}` : "unknown";
}

interface Handshake {
  protocol: string | null;
  // undefined: the runtime gives no group name (a hybrid group).
  classicalGroup: string | undefined;
}

describe.skipIf(!isOnEnv(TestEnv.Cloud))(
  "[Node.js] TLS key exchange with ClickHouse Cloud",
  () => {
    let host: string;
    let password: string;
    let client: ClickHouseClient | undefined;
    let agent: Https.Agent | undefined;

    beforeAll(() => {
      host = getFromEnv(EnvKeys.host);
      password = getFromEnv(EnvKeys.password);
    });

    afterEach(async () => {
      const c = client;
      client = undefined;
      try {
        await c?.close();
      } finally {
        agent?.destroy();
        agent = undefined;
      }
    });

    function createCloudClient(httpAgent?: Https.Agent): ClickHouseClient {
      client = createClient({
        url: `https://${host}:8443`,
        password,
        request_timeout: 60_000,
        // A failed request logs its error, which can show the host name.
        log: { level: ClickHouseLogLevel.OFF },
        ...(httpAgent !== undefined && { http_agent: httpAgent }),
      });
      return client;
    }

    function logLine(handshake: Handshake, group: string): void {
      console.log(
        `PQ-TLS protocol=https tls=${handshake.protocol} group=${group}` +
          ` hybrid_support=${hybridSupport()}` +
          ` stack=Node.js ${process.versions.node} OpenSSL ${process.versions.openssl}` +
          ` cloud=${cloudOf(host)} strict=${strict ? 1 : 0}`,
      );
    }

    function describeError(error: unknown): string {
      const err = error as NodeJS.ErrnoException;
      let message = String(err?.message ?? error);
      if (host !== "") {
        message = message.split(host).join("<host>");
      }
      return `${err?.code ?? err?.name ?? "Error"}: ${message}`;
    }

    // Pings the service with the client, and reads the TLS state of the
    // client's own socket when the response arrives. The service can still
    // be waking up, so the ping is tried more than once.
    async function pingAndReadHandshake(
      c: ClickHouseClient,
    ): Promise<{ result: PingResult; handshakes: Handshake[] }> {
      const handshakes: Handshake[] = [];
      const onRequestStart = (message: unknown) => {
        const { request } = message as { request: Http.ClientRequest };
        request.once("response", () => {
          const socket = request.socket as Tls.TLSSocket;
          const info = socket.getEphemeralKeyInfo() as {
            name?: string;
          } | null;
          handshakes.push({
            protocol: socket.getProtocol(),
            classicalGroup: info?.name,
          });
        });
      };
      DiagnosticsChannel.subscribe("http.client.request.start", onRequestStart);
      try {
        let result: PingResult = {
          success: false,
          error: new Error("no ping"),
        };
        for (let attempt = 1; attempt <= 3 && !result.success; attempt++) {
          handshakes.length = 0;
          result = await c.ping();
        }
        return { result, handshakes };
      } finally {
        DiagnosticsChannel.unsubscribe(
          "http.client.request.start",
          onRequestStart,
        );
      }
    }

    // One ping makes one request on a new connection.
    function onlyHandshake(handshakes: Handshake[]): Handshake {
      const [handshake, ...others] = handshakes;
      if (handshake === undefined || others.length > 0) {
        throw new Error(
          `Expected the TLS state of 1 connection, got ${handshakes.length}`,
        );
      }
      return handshake;
    }

    it("should complete a TLS 1.3 handshake with the default TLS settings", async () => {
      const { result, handshakes } =
        await pingAndReadHandshake(createCloudClient());
      if (!result.success) {
        throw new Error(`Ping failed: ${describeError(result.error)}`);
      }
      const handshake = onlyHandshake(handshakes);
      logLine(handshake, handshake.classicalGroup ?? "unknown");
      expect(handshake.protocol).toEqual("TLSv1.3");
      if (strict && hybridSupport() === "yes") {
        // A group name means a classical group.
        expect(
          handshake.classicalGroup,
          "strict mode: the handshake must use a hybrid group",
        ).toBeUndefined();
      }
    });

    // The group of a hybrid handshake cannot be read (see above). Thus
    // strict mode makes one more connection that offers only the hybrid
    // group: a classical service refuses it.
    it(`should connect with only ${HybridGroup} in strict mode`, async ({
      skip,
    }) => {
      if (!strict) {
        skip("strict mode is off (CH_EXPECT_HYBRID_KEX is not 1)");
      }
      const support = hybridSupport();
      if (support !== "yes") {
        skip(`the runtime has no ${HybridGroup} (${support})`);
      }
      // A test-only agent; the client never sets the TLS groups itself.
      agent = new Https.Agent({
        keepAlive: true,
        minVersion: "TLSv1.3",
        ecdhCurve: HybridGroup,
      });
      const { result, handshakes } = await pingAndReadHandshake(
        createCloudClient(agent),
      );
      if (!result.success) {
        throw new Error(
          `Ping with only ${HybridGroup} failed: ${describeError(result.error)}`,
        );
      }
      const handshake = onlyHandshake(handshakes);
      logLine(handshake, HybridGroup);
      expect(handshake.protocol).toEqual("TLSv1.3");
      expect(handshake.classicalGroup).toBeUndefined();
    });
  },
);
