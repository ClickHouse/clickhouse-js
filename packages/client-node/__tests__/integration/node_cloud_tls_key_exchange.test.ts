import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as DiagnosticsChannel from "node:diagnostics_channel";
import type Http from "node:http";
import Https from "node:https";
import type Net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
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
// Cloud is still rolling out this group, so the classical group X25519
// passes, unless strict mode is on: with CH_EXPECT_HYBRID_KEX=1, the test
// fails unless the handshake is hybrid.
//
// With the default settings, Node.js 22, 24 and 26 send key shares for
// X25519MLKEM768 and X25519 only, and Cloud keeps X25519 as its classical
// group: a classical Cloud endpoint selects X25519 with no HelloRetryRequest.
// Node.js does not show a HelloRetryRequest, so the test cannot tell a group
// that the server asked for from a group that the client sent. Thus another
// classical group (for example P-256 or P-384) fails the test also when
// strict mode is off: with Cloud, it means that the client did not send the
// default key shares.
//
// Each connection logs one line, with the same keys in each ClickHouse client:
//   PQ-TLS protocol=https tls=<version> group=<group> hybrid_support=<yes|no:<reason>>
//     stack=<Node.js and OpenSSL versions> cloud=<provider>/<region> strict=<0|1>
// getEphemeralKeyInfo() gives the group. For a hybrid group, Node.js 24 and 26
// give its name (type TLSGroup), but Node.js 22 gives an empty object: the
// line then shows group=unknown, and strict mode relies on one more
// connection that offers only the hybrid group (a classical service refuses
// it).
// The messages of this test never show a host name, the credentials or the
// text of a server response.

const HybridGroup = "X25519MLKEM768";
// The hybrid ML-KEM groups of OpenSSL 3.5.
const HybridGroups = [HybridGroup, "SecP256r1MLKEM768", "SecP384r1MLKEM1024"];
// The classical group of the default key shares (see above).
const ClassicalGroup = "X25519";

// Empty or 0: off. Another value fails the test (beforeAll), so that a
// wrong value does not turn strict mode off with no error.
const strictValue = process.env["CH_EXPECT_HYBRID_KEX"] ?? "";
const strict = strictValue === "1";
// A retry can connect to another endpoint of the service, and hide a
// TLS 1.2 or classical handshake: the checked tests do not retry.
const NoRetry = { retry: 0 };

// The Cloud job stops after 5 minutes, and its steps before the tests take
// up to about 1 minute: no wake-up ping starts after 2 minutes. A ping that
// started before can end up to twice its request timeout later.
const WakeUpPeriodMs = 120_000;
// The request timeout of the checked pings, when the service is awake. A
// stalled handshake fails the ping after about twice this time, so that
// both checked tests fail in the Cloud job, not after it stops.
const CheckTimeoutMs = 20_000;

// TLS, certificate and DNS errors do not go away when the service wakes up.
// The certificate errors are the codes that Node.js gives to the OpenSSL
// certificate verification errors.
function isPermanentError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code ?? "";
  return (
    /^(EPROTO|ENOTFOUND|ERR_TLS_|ERR_SSL_|CERT_|CRL_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|ERROR_IN_)/.test(
      code,
    ) ||
    [
      "HOSTNAME_MISMATCH",
      "INVALID_CA",
      "INVALID_PURPOSE",
      "OUT_OF_MEM",
      "PATH_LENGTH_EXCEEDED",
    ].includes(code)
  );
}

// The messages of the client itself, with no host name and no server text.
const ClientMessages = ["Timeout error.", "The user aborted a request."];

// Describes an error only with its fixed parts: the error code, the OpenSSL
// reason and alert number, or a message of the client itself. Other text of
// an error message can show host names (the names of a certificate, a DNS
// name) or the text of a server response, which can name the user.
function describeError(error: unknown): string {
  const err = error as
    | { code?: unknown; type?: unknown; name?: unknown; message?: unknown }
    | undefined;
  const message = String(err?.message ?? "");
  const parts: string[] = [];
  if (typeof err?.type === "string" && /^[A-Z0-9_]+$/.test(err.type)) {
    // A ClickHouseError: the server's error code and name.
    parts.push(`ClickHouseError ${String(err.code)} ${err.type}`);
  } else if (typeof err?.code === "string" && /^[A-Z0-9_]+$/.test(err.code)) {
    parts.push(err.code);
  } else if (typeof err?.name === "string" && /^\w+$/.test(err.name)) {
    parts.push(err.name);
  } else {
    parts.push("Error");
  }
  const reason = /:SSL routines:\w+:([a-z0-9 /]+):/i.exec(message);
  if (reason !== null) {
    parts.push(`(${reason[1]})`);
  }
  const alert = /SSL alert number (\d+)/.exec(message);
  if (alert !== null) {
    parts.push(`alert ${alert[1]}`);
  }
  if (ClientMessages.includes(message)) {
    parts.push(message);
  }
  return parts.join(" ");
}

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
// A private endpoint has one more label before the provider: vpce (AWS),
// p (GCP) or privatelink (Azure).
function cloudOf(host: string): string {
  const match =
    /^[^.]+\.([a-z0-9-]+)\.(?:(?:vpce|p|privatelink)\.)?([a-z0-9-]+)\.clickhouse\.cloud\.?$/i.exec(
      host,
    );
  return match ? `${match[2]}/${match[1]}`.toLowerCase() : "unknown";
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
      try {
        return createClient({
          url: `https://${host}:8443`,
          password,
          request_timeout: requestTimeout,
          // A failed request logs its error, which can show the host name.
          log: { level: ClickHouseLogLevel.OFF },
          ...(httpAgent !== undefined && { http_agent: httpAgent }),
        });
      } catch (error) {
        // The error for a malformed URL keeps the URL in its cause, and
        // Vitest prints the cause: throw an error with no cause.
        throw new Error(`Cannot create the client: ${describeError(error)}`);
      }
    }

    // The service can be idle. Wake it up with a client whose connections
    // the test does not check, so that each test pings only once. A ping
    // that fails quickly (for example, a 503 while the service starts) is
    // tried again 1 s later, until the wake-up period ends. A TLS,
    // certificate or DNS error stops the wake-up at once. Each failed ping
    // is printed, so that the log has the reason also when the job stops.
    beforeAll(async () => {
      if (!["", "0", "1"].includes(strictValue)) {
        throw new Error("CH_EXPECT_HYBRID_KEX must be empty, 0 or 1");
      }
      host = getFromEnv(EnvKeys.host);
      password = getFromEnv(EnvKeys.password);
      const wakeUpClient = createCloudClient(10_000);
      try {
        const deadline = Date.now() + WakeUpPeriodMs;
        let lastError: unknown;
        let attempt = 0;
        do {
          const result = await wakeUpClient.ping();
          if (result.success) {
            return;
          }
          lastError = result.error;
          attempt++;
          console.warn(
            `Wake-up ping ${attempt} failed: ${describeError(lastError)}`,
          );
          if (isPermanentError(lastError)) {
            break;
          }
          await sleep(1_000);
        } while (Date.now() < deadline);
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
    // socket when its handshake completes. Each completed handshake is
    // logged before a check can fail, so that the log has its group also
    // when the ping fails. The ping must use exactly one new connection: a
    // failed handshake before a good one is also a connection. Each test
    // file runs in its own worker, so the channels see only the connections
    // of this test. With a restricted agent, the ping must use a socket of
    // this agent. The agent offers only one group, so a completed handshake
    // on its socket used this group: it is logged for group=unknown.
    async function pingAndReadHandshake(
      c: ClickHouseClient,
      what: string,
      restricted?: { agent: Https.Agent; group: string },
    ): Promise<Handshake> {
      const connections: Array<{
        socket: Net.Socket;
        handshake?: Handshake;
      }> = [];
      const responseSockets: Net.Socket[] = [];
      const isRestrictedSocket = (socket: Net.Socket) =>
        restricted !== undefined &&
        Object.values(restricted.agent.sockets).some(
          (sockets) => sockets?.includes(socket) ?? false,
        );
      const restrictedSockets = new Set<Net.Socket>();
      const onSocket = (message: unknown) => {
        const socket = (message as { socket: Tls.TLSSocket }).socket;
        const connection: (typeof connections)[number] = { socket };
        connections.push(connection);
        socket.once("secureConnect", () => {
          connection.handshake = {
            protocol: socket.getProtocol(),
            group: groupOf(socket),
          };
        });
      };
      const onRequestStart = (message: unknown) => {
        const { request } = message as { request: Http.ClientRequest };
        request.once("response", () => {
          const socket = request.socket;
          if (socket === null) {
            return;
          }
          responseSockets.push(socket);
          // The agent still holds the socket while the response is read.
          if (isRestrictedSocket(socket)) {
            restrictedSockets.add(socket);
          }
        });
      };
      DiagnosticsChannel.subscribe("net.client.socket", onSocket);
      DiagnosticsChannel.subscribe("http.client.request.start", onRequestStart);
      let result: PingResult;
      try {
        result = await c.ping();
      } finally {
        DiagnosticsChannel.unsubscribe("net.client.socket", onSocket);
        DiagnosticsChannel.unsubscribe(
          "http.client.request.start",
          onRequestStart,
        );
      }
      for (const { socket, handshake } of connections) {
        if (handshake !== undefined) {
          logLine(
            handshake,
            handshake.group === "unknown" &&
              restricted !== undefined &&
              restrictedSockets.has(socket)
              ? restricted.group
              : handshake.group,
          );
        }
      }
      if (!result.success) {
        throw new Error(`${what} failed: ${describeError(result.error)}`);
      }
      const [connection, ...others] = connections;
      if (
        connection?.handshake === undefined ||
        others.length > 0 ||
        responseSockets.length !== 1 ||
        responseSockets[0] !== connection.socket
      ) {
        throw new Error(
          `${what}: expected 1 new connection with 1 response, got ` +
            `${connections.length} connections with ${responseSockets.length} responses`,
        );
      }
      if (
        restricted !== undefined &&
        !restrictedSockets.has(connection.socket)
      ) {
        throw new Error(`${what}: the ping did not use the test's agent`);
      }
      return connection.handshake;
    }

    it(
      "should complete a TLS 1.3 handshake with the default TLS settings",
      NoRetry,
      async () => {
        client = createCloudClient(CheckTimeoutMs);
        const handshake = await pingAndReadHandshake(client, "Ping");
        expect(handshake.protocol).toEqual("TLSv1.3");
        // Node.js 22 gives no name for a hybrid group: "unknown".
        expect(
          [...HybridGroups, ClassicalGroup, "unknown"],
          `the handshake used ${handshake.group}, a group that the client does not send a key share for by default`,
        ).toContain(handshake.group);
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
      NoRetry,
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
        client = createCloudClient(CheckTimeoutMs, agent);
        const handshake = await pingAndReadHandshake(
          client,
          `Ping with only ${HybridGroup}`,
          { agent, group: HybridGroup },
        );
        expect(handshake.protocol).toEqual("TLSv1.3");
        expect([HybridGroup, "unknown"]).toContain(handshake.group);
      },
    );
  },
);
