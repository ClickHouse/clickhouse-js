import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as DiagnosticsChannel from "node:diagnostics_channel";
import type Http from "node:http";
import Https from "node:https";
import type Net from "node:net";
import type Tls from "node:tls";
import {
  ClickHouseLogLevel,
  createClient,
  type ClickHouseClient,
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
// getEphemeralKeyInfo() gives the group. For a hybrid group, Node.js 24 and 26
// give its name (type TLSGroup), but Node.js 22 gives an empty object: the
// line then shows group=unknown, and strict mode relies on one more
// connection that offers only the hybrid group (a classical service refuses
// it).
// The messages of this test never show the host name or the credentials.

const HybridGroup = "X25519MLKEM768";
// The hybrid ML-KEM groups of OpenSSL 3.5.
const HybridGroups = [HybridGroup, "SecP256r1MLKEM768", "SecP384r1MLKEM1024"];

const strict = process.env["CH_EXPECT_HYBRID_KEX"] === "1";
// A retry can connect to another endpoint of the service, and hide a
// classical handshake: strict mode does not retry.
const strictOptions = strict ? { retry: 0 } : {};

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

// A Cloud host name, also a wildcard name (*.<region>.<provider>.clickhouse.cloud).
const CloudHostName =
  /(?:\*\.)?(?:[a-z0-9-]+\.)+clickhouse\.cloud(?![a-z0-9-])/gi;

// The host names of Cloud services are <id>.<region>.<provider>.clickhouse.cloud.
function cloudOf(host: string): string {
  const match = /^[^.]+\.([a-z0-9-]+)\.([a-z0-9-]+)\.clickhouse\.cloud$/i.exec(
    host,
  );
  return match ? `${match[2]}/${match[1]}` : "unknown";
}

interface Handshake {
  protocol: string | null;
  // "unknown" when the runtime does not give the group.
  group: string;
}

function groupOf(socket: Tls.TLSSocket): string {
  const info = socket.getEphemeralKeyInfo() as {
    type?: string;
    name?: string;
    size?: number;
  } | null;
  if (info?.type === "DH") {
    return `ffdhe${info.size}`;
  }
  return info?.name ?? "unknown";
}

function isHybrid(group: string): boolean {
  return HybridGroups.includes(group);
}

describe.skipIf(!isOnEnv(TestEnv.Cloud))(
  "[Node.js] TLS key exchange with ClickHouse Cloud",
  () => {
    let host: string;
    let password: string;
    let client: ClickHouseClient | undefined;
    let agent: Https.Agent | undefined;

    function createCloudClient(
      requestTimeout: number,
      httpAgent?: Https.Agent,
    ): ClickHouseClient {
      return createClient({
        url: `https://${host}:8443`,
        password,
        request_timeout: requestTimeout,
        // A failed request logs its error, which can show the host name.
        log: { level: ClickHouseLogLevel.OFF },
        ...(httpAgent !== undefined && { http_agent: httpAgent }),
      });
    }

    function describeError(error: unknown): string {
      const err = error as NodeJS.ErrnoException;
      let message = String(err?.message ?? error);
      if (host !== "") {
        // Node.js shows the host name in lower case.
        const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        message = message.replace(new RegExp(escaped, "gi"), "<host>");
      }
      // A certificate error (ERR_TLS_CERT_ALTNAME_INVALID) shows the names
      // of the certificate, which can be those of other Cloud services.
      message = message.replace(CloudHostName, "<cloud-host>");
      return `${err?.code ?? err?.name ?? "Error"}: ${message}`;
    }

    // The service can be idle. Wake it up with a client whose connections
    // the test does not check, so that each test pings only once.
    beforeAll(async () => {
      host = getFromEnv(EnvKeys.host);
      password = getFromEnv(EnvKeys.password);
      const wakeUpClient = createCloudClient(10_000);
      try {
        let lastError: unknown;
        for (let attempt = 1; attempt <= 30; attempt++) {
          const result = await wakeUpClient.ping();
          if (result.success) {
            return;
          }
          lastError = result.error;
        }
        throw new Error(
          `The service did not wake up: ${describeError(lastError)}`,
        );
      } finally {
        await wakeUpClient.close();
      }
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

    function logLine(handshake: Handshake, group: string): void {
      console.log(
        `PQ-TLS protocol=https tls=${handshake.protocol} group=${group}` +
          ` hybrid_support=${hybridSupport()}` +
          ` stack=Node.js ${process.versions.node} OpenSSL ${process.versions.openssl}` +
          ` cloud=${cloudOf(host)} strict=${strict ? 1 : 0}`,
      );
    }

    // Pings the service once, and reads the TLS state of the client's own
    // socket when the response arrives. The ping must use exactly one new
    // connection: a failed handshake before a good one is also a connection.
    // Each test file runs in its own worker, so the channels see only the
    // connections of this test.
    async function pingAndReadHandshake(
      c: ClickHouseClient,
      what: string,
    ): Promise<Handshake> {
      const sockets = new Set<Net.Socket>();
      const handshakes: Array<Handshake & { socket: Net.Socket }> = [];
      const onSocket = (message: unknown) => {
        sockets.add((message as { socket: Net.Socket }).socket);
      };
      const onRequestStart = (message: unknown) => {
        const { request } = message as { request: Http.ClientRequest };
        request.once("response", () => {
          const socket = request.socket as Tls.TLSSocket;
          handshakes.push({
            socket,
            protocol: socket.getProtocol(),
            group: groupOf(socket),
          });
        });
      };
      DiagnosticsChannel.subscribe("net.client.socket", onSocket);
      DiagnosticsChannel.subscribe("http.client.request.start", onRequestStart);
      try {
        const result = await c.ping();
        if (!result.success) {
          throw new Error(`${what} failed: ${describeError(result.error)}`);
        }
      } finally {
        DiagnosticsChannel.unsubscribe("net.client.socket", onSocket);
        DiagnosticsChannel.unsubscribe(
          "http.client.request.start",
          onRequestStart,
        );
      }
      const [handshake, ...others] = handshakes;
      if (
        handshake === undefined ||
        others.length > 0 ||
        sockets.size !== 1 ||
        !sockets.has(handshake.socket)
      ) {
        throw new Error(
          `${what}: expected 1 new connection with 1 response, got ` +
            `${sockets.size} connections with ${handshakes.length} responses`,
        );
      }
      return { protocol: handshake.protocol, group: handshake.group };
    }

    it(
      "should complete a TLS 1.3 handshake with the default TLS settings",
      strictOptions,
      async () => {
        client = createCloudClient(60_000);
        const handshake = await pingAndReadHandshake(client, "Ping");
        logLine(handshake, handshake.group);
        expect(handshake.protocol).toEqual("TLSv1.3");
        if (
          strict &&
          hybridSupport() === "yes" &&
          handshake.group !== "unknown"
        ) {
          expect(
            isHybrid(handshake.group),
            `strict mode: the handshake must use a hybrid group, got ${handshake.group}`,
          ).toBe(true);
        }
      },
    );

    // Node.js 22 does not give the hybrid group (see above). Thus strict
    // mode makes one more connection that offers only the hybrid group: a
    // classical service refuses it.
    it(
      `should connect with only ${HybridGroup} in strict mode`,
      strictOptions,
      async ({ skip }) => {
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
        client = createCloudClient(60_000, agent);
        const handshake = await pingAndReadHandshake(
          client,
          `Ping with only ${HybridGroup}`,
        );
        // The agent offers only one group: a completed handshake used it.
        logLine(
          handshake,
          handshake.group === "unknown" ? HybridGroup : handshake.group,
        );
        expect(handshake.protocol).toEqual("TLSv1.3");
        expect([HybridGroup, "unknown"]).toContain(handshake.group);
      },
    );
  },
);
