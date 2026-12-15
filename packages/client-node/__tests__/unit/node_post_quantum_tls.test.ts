import { describe, it, expect, afterAll, afterEach, beforeEach } from "vitest";
import ChildProcess from "node:child_process";
import Crypto from "node:crypto";
import { once } from "node:events";
import * as Fs from "node:fs";
import Https from "node:https";
import Net from "node:net";
import type { AddressInfo } from "node:net";
import Os from "node:os";
import Path from "node:path";
import Tls from "node:tls";
import { createClient, type ClickHouseClient } from "../../src";
import {
  cert,
  certsPath,
  type ClientProcessReport,
  type Connection,
  connections,
  key,
  pingAndWait,
  waitForLateConnections,
} from "../utils/post_quantum_tls_clients";
import { sleep } from "../utils/sleep";

// TLS group code points (IANA "TLS Supported Groups" registry).
const X25519 = 0x001d;
const X448 = 0x001e;
const P256 = 0x0017;
const P384 = 0x0018;
const P521 = 0x0019;
const ffdhe2048 = 0x0100;
const ffdhe3072 = 0x0101;
const ffdhe4096 = 0x0102;
const ffdhe6144 = 0x0103;
const ffdhe8192 = 0x0104;
const brainpoolP256r1tls13 = 0x001f;
const brainpoolP384r1tls13 = 0x0020;
const brainpoolP512r1tls13 = 0x0021;
const SecP256r1MLKEM768 = 0x11eb;
const X25519MLKEM768 = 0x11ec;
const SecP384r1MLKEM1024 = 0x11ed;
const hybridGroups = [SecP256r1MLKEM768, X25519MLKEM768, SecP384r1MLKEM1024];

// The names of the groups for the ecdhCurve option of a test server.
const groupNames = new Map([
  [X25519MLKEM768, "X25519MLKEM768"],
  [SecP256r1MLKEM768, "SecP256r1MLKEM768"],
  [SecP384r1MLKEM1024, "SecP384r1MLKEM1024"],
  [X25519, "X25519"],
  [X448, "X448"],
  [P256, "P-256"],
  [P384, "P-384"],
  [P521, "P-521"],
  [ffdhe2048, "ffdhe2048"],
  [ffdhe3072, "ffdhe3072"],
  [ffdhe4096, "ffdhe4096"],
  [ffdhe6144, "ffdhe6144"],
  [ffdhe8192, "ffdhe8192"],
  [0x0200, "MLKEM512"],
  [0x0201, "MLKEM768"],
  [0x0202, "MLKEM1024"],
  [brainpoolP256r1tls13, "brainpoolP256r1tls13"],
  [brainpoolP384r1tls13, "brainpoolP384r1tls13"],
  [brainpoolP512r1tls13, "brainpoolP512r1tls13"],
]);
// The classical elliptic curves, which a TLS 1.2 server can also select.
const ellipticCurves = [X25519, X448, P256, P384, P521];

// The ways in which a server, or a device between the client and the
// server, can stop a TLS handshake after the ClientHello: a fatal alert, a
// close with no alert, a TCP reset, an HTTP answer, or no answer (a stall).
const alertDescriptions = {
  handshake_failure: 40,
  illegal_parameter: 47,
  protocol_version: 70,
  internal_error: 80,
};
type StopMode =
  "close" | "reset" | "http" | "stall" | keyof typeof alertDescriptions;
const stopModes: StopMode[] = [
  "close",
  "reset",
  "http",
  "stall",
  "handshake_failure",
  "illegal_parameter",
  "protocol_version",
  "internal_error",
];

function stopHandshake(socket: Net.Socket, stop: StopMode): void {
  switch (stop) {
    case "close":
      socket.end();
      return;
    case "reset":
      socket.resetAndDestroy();
      return;
    case "http":
      socket.end(
        "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
      return;
    case "stall":
      return;
    default:
      // A fatal alert record (RFC 8446, sections 5.1 and 6).
      socket.end(Buffer.from([21, 3, 3, 0, 2, 2, alertDescriptions[stop]]));
  }
}

type Versions = Record<string, string | undefined>;
const versions: Versions = process.versions;
const bunVersion = versions["bun"];
const isBun = bunVersion !== undefined;

// The version texts that the table can place: "major.minor.patch". OpenSSL
// can also have the suffix "+quic" (the quictls builds of Node.js 22 before
// 22.15).
const bunVersionText = /^(\d+)\.(\d+)\.(\d+)$/;
const opensslVersionText = /^(\d+)\.(\d+)\.(\d+)(?:\+quic)?$/;

// Returns undefined for a version text that does not match the pattern.
function versionAtLeast(
  version: string,
  pattern: RegExp,
  minimum: number[],
): boolean | undefined {
  const match = pattern.exec(version);
  if (match === null) {
    return undefined;
  }
  const parts = match.slice(1, 4).map(Number);
  for (const [i, min] of minimum.entries()) {
    const part = parts[i] ?? 0;
    if (part !== min) {
      return part > min;
    }
  }
  return true;
}

// The client does not set the TLS groups: it offers the default groups of the
// runtime. This fixed table says whether the runtime offers the hybrid
// post-quantum group X25519MLKEM768 by default. A test below compares it
// with what the runtime does, so that a runtime that gets the group (for
// example, by a backport) or loses it fails the test until the table is
// updated.
// - Node.js: OpenSSL 3.5 is the first release that supports X25519MLKEM768
//   (Node.js 22.20+, 24.5+ and 26).
// - Bun links BoringSSL and reports the fixed OpenSSL version 1.1.0. Bun
//   1.4.1 is the first release that offers X25519MLKEM768 by default.
// `supported` is undefined for a runtime that the table cannot place: another
// runtime, or a version text that is not "major.minor.patch" (for example,
// "dev", an empty text, or a pre-release such as "3.6.0-dev"). Then every
// test fails with a message to update the table. "No" is not a safe guess:
// on a "no" runtime, the tests of X25519MLKEM768 do not run, so a runtime
// with the hybrid groups turned off would pass.
function hybridSupportOfRuntime(v: Versions): {
  runtime: string;
  supported: boolean | undefined;
} {
  const bun = v["bun"];
  if (bun !== undefined) {
    return {
      runtime: `Bun "${bun}"`,
      supported: versionAtLeast(bun, bunVersionText, [1, 4, 1]),
    };
  }
  // Deno and Electron also report a Node.js version, but they do not use
  // the OpenSSL of the table.
  const other = ["deno", "electron"].find((name) => v[name] !== undefined);
  if (other !== undefined) {
    return { runtime: `${other} "${v[other]}"`, supported: undefined };
  }
  const node = v["node"];
  if (node === undefined) {
    return {
      runtime: "a runtime with no Node.js version",
      supported: undefined,
    };
  }
  const openssl = v["openssl"] ?? "";
  return {
    runtime: `Node.js ${node} with OpenSSL "${openssl}"`,
    supported: versionAtLeast(openssl, opensslVersionText, [3, 5]),
  };
}
const hybridSupport = hybridSupportOfRuntime(versions);

// The tests of X25519MLKEM768 need a test server that accepts only the
// groups of its ecdhCurve option. Bun's https server ignores this option
// before Bun 1.4.4. The tests run on a runtime that the table cannot place,
// so that they fail there.
const serverHonorsEcdhCurve =
  bunVersion === undefined ||
  versionAtLeast(bunVersion, bunVersionText, [1, 4, 4]) !== false;
const runHybridTests =
  hybridSupport.supported !== false && serverHonorsEcdhCurve;

// Bun's TLS client before Bun 1.4.0 ignores the ecdhCurve option and
// tls.DEFAULT_ECDH_CURVE. For a host name, it also opens a second TCP
// connection that sends nothing. When a server stops the handshake after the
// ClientHello, it reports other errors (a host name error for an alert, no
// syscall for a TCP reset).
const bunClientBefore140 =
  bunVersion !== undefined &&
  versionAtLeast(bunVersion, bunVersionText, [1, 4, 0]) === false;
const clientHonorsEcdhCurve = !bunClientBefore140;

// The clients connect by a host name, as most applications do, and some
// tests also by IP address: a client that changes its TLS settings only for
// one of them fails. The https module sends a host name as the server name
// (SNI), and no server name for an IP address. Bun before 1.4.0 connects by
// IP address only (see above).
const hosts = bunClientBefore140 ? ["127.0.0.1"] : ["localhost", "127.0.0.1"];
const [defaultHost = "127.0.0.1"] = hosts;

// Bun's https server emits no tlsClientError event, so the tests check the
// reason of a refused handshake only on Node.js. On Bun, the recorded
// ClientHellos are the check.
const serverReportsTlsErrors = !isBun;
const noSuitableKeyShare = serverReportsTlsErrors
  ? expect.objectContaining({ code: "ERR_SSL_NO_SUITABLE_KEY_SHARE" })
  : undefined;

// The groups that the test server can use alone, for a server that refuses
// the default groups of the client. Bun's BoringSSL can serve none of the
// groups of the Node.js list, and Node.js offers P-521 by default. A system
// TLS configuration can add groups to the defaults, for example the other
// hybrid groups and the FFDHE groups. Then the test takes the next group of
// the list, and the list ends with the brainpool groups of TLS 1.3.
const refusalGroups = isBun
  ? [{ name: "P-521", code: P521 }]
  : [
      { name: "SecP384r1MLKEM1024", code: SecP384r1MLKEM1024 },
      { name: "SecP256r1MLKEM768", code: SecP256r1MLKEM768 },
      { name: "ffdhe8192", code: ffdhe8192 },
      { name: "brainpoolP512r1tls13", code: brainpoolP512r1tls13 },
      { name: "brainpoolP384r1tls13", code: brainpoolP384r1tls13 },
    ];

// The fields of a TLS ClientHello that decide what a server can select, in
// the order of the client: the groups of the supported_groups extension, the
// groups of the key_share extension, the TLS versions, the cipher suites, the
// signature schemes, the ALPN protocols, the server name (SNI), and the
// extension types. The extension types leave out padding, which BoringSSL
// (Bun) adds for some lengths of the ClientHello (for example, with
// pre_shared_key).
interface ClientHello {
  groups: number[];
  keyShares: number[];
  versions: number[];
  cipherSuites: number[];
  signatureSchemes: number[];
  alpn: string[];
  serverName?: string;
  extensions: number[];
}

const leftOutExtensions = [21]; // padding
// The extensions that a client sends to resume the session of an earlier
// connection.
const resumptionExtensions = [41, 42]; // pre_shared_key, early_data

// The groups and key shares of each entry of a recorder, for the tests that
// expect fixed group lists.
function groupsOf(
  entries: Array<ClientHello | Error>,
): Array<{ groups: number[]; keyShares: number[] } | Error> {
  return entries.map((e) =>
    e instanceof Error ? e : { groups: e.groups, keyShares: e.keyShares },
  );
}

function readerOf(bytes: Buffer) {
  let offset = 0;
  const read = (length: number): Buffer => {
    if (offset + length > bytes.length) {
      throw new Error("Truncated ClientHello");
    }
    offset += length;
    return bytes.subarray(offset - length, offset);
  };
  const readUInt = (length: number): number =>
    read(length).readUIntBE(0, length);
  return {
    read,
    readUInt,
    // A field with a length prefix of the given size, in bytes.
    readVector: (lengthSize: number): Buffer => read(readUInt(lengthSize)),
    atEnd: (): boolean => offset === bytes.length,
  };
}

// Joins the fragments of the handshake records at the start of a connection
// (RFC 8446, section 5.1). Returns undefined while the data does not hold the
// complete first handshake message.
function firstHandshakeMessage(data: Buffer): Buffer | undefined {
  const fragments: Buffer[] = [];
  let offset = 0;
  while (offset + 5 <= data.length) {
    if (data[offset] !== 22) {
      throw new Error(
        "A TLS record before the end of the ClientHello is not a handshake record",
      );
    }
    const end = offset + 5 + data.readUInt16BE(offset + 3);
    if (end > data.length) {
      return undefined;
    }
    fragments.push(data.subarray(offset + 5, end));
    offset = end;
    const message = Buffer.concat(fragments);
    if (message.length >= 4 && message.length >= 4 + message.readUIntBE(1, 3)) {
      return message;
    }
  }
  return undefined;
}

// The 2-byte code points of a field.
function codesOf(field: Buffer): number[] {
  const codes = readerOf(field);
  const result: number[] = [];
  while (!codes.atEnd()) {
    result.push(codes.readUInt(2));
  }
  return result;
}

// Parses a ClientHello handshake message (RFC 8446, sections 4.1.2 and 4.2;
// RFC 6066, section 3; RFC 7301, section 3.1).
function parseClientHello(message: Buffer): ClientHello {
  const handshake = readerOf(message);
  if (handshake.readUInt(1) !== 1) {
    throw new Error("The first handshake message is not a ClientHello");
  }
  const hello = readerOf(handshake.readVector(3));
  hello.read(2 + 32); // legacy_version, random
  hello.readVector(1); // legacy_session_id
  const result: ClientHello = {
    groups: [],
    keyShares: [],
    versions: [],
    cipherSuites: codesOf(hello.readVector(2)),
    signatureSchemes: [],
    alpn: [],
    extensions: [],
  };
  hello.readVector(1); // legacy_compression_methods
  const extensions = readerOf(hello.readVector(2));
  while (!extensions.atEnd()) {
    const type = extensions.readUInt(2);
    const data = readerOf(extensions.readVector(2));
    if (!leftOutExtensions.includes(type)) {
      result.extensions.push(type);
    }
    if (type === 0) {
      // server_name: the first name of type host_name (0)
      const names = readerOf(data.readVector(2));
      while (!names.atEnd()) {
        const nameType = names.readUInt(1);
        const name = names.readVector(2).toString("latin1");
        if (nameType === 0) {
          result.serverName ??= name;
        }
      }
    } else if (type === 10) {
      // supported_groups
      result.groups = codesOf(data.readVector(2));
    } else if (type === 13) {
      // signature_algorithms
      result.signatureSchemes = codesOf(data.readVector(2));
    } else if (type === 16) {
      // application_layer_protocol_negotiation
      const protocols = readerOf(data.readVector(2));
      while (!protocols.atEnd()) {
        result.alpn.push(protocols.readVector(1).toString("latin1"));
      }
    } else if (type === 43) {
      // supported_versions
      result.versions = codesOf(data.readVector(1));
    } else if (type === 51) {
      // key_share
      const shares = readerOf(data.readVector(2));
      while (!shares.atEnd()) {
        result.keyShares.push(shares.readUInt(2));
        shares.readVector(2); // key_exchange
      }
    }
  }
  return result;
}

interface TestServer {
  https: Https.Server;
  proxy: Net.Server;
  sockets: Set<Net.Socket>;
  // One entry for each connection to the proxy: the parsed ClientHello, or
  // an error when the connection does not start with a complete ClientHello.
  clientHellos: Array<ClientHello | Error>;
}

function portOf(s: Net.Server): number {
  // SAFETY: the servers of this file listen on a TCP address, so address() is an AddressInfo
  return (s.address() as AddressInfo).port;
}

async function closeServer(s: Net.Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    s.close((err) => (err ? reject(err) : resolve())),
  );
}

async function stopServer(s: TestServer): Promise<void> {
  for (const socket of s.sockets) {
    socket.destroy();
  }
  try {
    if (s.proxy.listening) {
      await closeServer(s.proxy);
    }
  } finally {
    if (s.https.listening) {
      await closeServer(s.https);
    }
  }
}

const runtimeDefaults = {
  DEFAULT_ECDH_CURVE: Tls.DEFAULT_ECDH_CURVE,
  DEFAULT_MIN_VERSION: Tls.DEFAULT_MIN_VERSION,
  DEFAULT_MAX_VERSION: Tls.DEFAULT_MAX_VERSION,
  DEFAULT_CIPHERS: Tls.DEFAULT_CIPHERS,
};

// The TLS options of the command line of this process (for example,
// --openssl-config=<file> from the --execArgv option of Vitest), for the new
// processes of the tests, so that they use the TLS configuration of this
// process. NODE_OPTIONS reaches them with the environment.
const tlsOption =
  /^--(openssl-config|openssl-shared-config|openssl-legacy-provider|tls-|use-openssl-ca|use-bundled-ca|use-system-ca|enable-fips|force-fips)/;
const tlsOptionWithValue = /^--(openssl-config|tls-cipher-list|tls-keylog)$/;
const tlsExecArgv = process.execArgv.flatMap((arg, i, args) => {
  if (!tlsOption.test(arg)) {
    return [];
  }
  const value = args[i + 1];
  return tlsOptionWithValue.test(arg) && value !== undefined
    ? [arg, value]
    : [arg];
});
// The same with no --openssl-config, for a new process that gets an OpenSSL
// config file of its own (with --openssl-config, which wins over
// OPENSSL_CONF and NODE_OPTIONS).
const tlsExecArgvWithoutConfig = tlsExecArgv.filter(
  (arg, i, args) =>
    !/^--openssl-config(=|$)/.test(arg) &&
    !(args[i - 1] === "--openssl-config"),
);

describe("[Node.js] TLS 1.3 key exchange", () => {
  // The servers of the running test, which afterEach stops.
  const servers: TestServer[] = [];
  let client: ClickHouseClient | undefined;

  beforeEach(() => {
    if (hybridSupport.supported === undefined) {
      throw new Error(
        `The table in hybridSupportOfRuntime() cannot place ` +
          `${hybridSupport.runtime}. Update the table.`,
      );
    }
  });

  afterEach(async () => {
    Object.assign(Tls, runtimeDefaults);
    const c = client;
    client = undefined;
    try {
      await c?.close();
    } finally {
      for (const s of servers.splice(0)) {
        await stopServer(s);
      }
    }
  });

  // A server that a test uses only for a short time, before its own servers.
  async function stopTemporaryServer(s: TestServer): Promise<void> {
    servers.splice(servers.indexOf(s), 1);
    await stopServer(s);
  }

  // The HTTPS server accepts only TLS 1.3 (or tlsVersion) and the given
  // group, so that the handshake completes only if the client offers this
  // group. Node.js cannot report the groups of a connection, so the clients
  // connect to a TCP proxy in front of the HTTPS server. The proxy counts the
  // connections, also a connection with no TLS, and reads the ClientHello of
  // each one. When the first bytes of a connection are not a TLS handshake
  // record, the entry of the connection is an error. The tests that ping in
  // this process count the connections 250 ms after the pings end
  // (waitForLateConnections()), so that a connection that starts in that
  // time is counted too. With stopAfterClientHello, the proxy does not
  // connect to the HTTPS server: after the ClientHello of each connection, it
  // stops the handshake in the given way (see StopMode). With
  // closeAfterResponse, the HTTPS server closes the connection after each
  // response, so that each request of a client makes a new connection.
  async function startServer(
    ecdhCurve: string,
    {
      stopAfterClientHello,
      closeAfterResponse = false,
      tlsVersion = "TLSv1.3",
    }: {
      stopAfterClientHello?: StopMode;
      closeAfterResponse?: boolean;
      tlsVersion?: Tls.SecureVersion;
    } = {},
  ): Promise<TestServer> {
    const https = Https.createServer(
      {
        cert,
        key,
        minVersion: tlsVersion,
        maxVersion: tlsVersion,
        ecdhCurve,
      },
      (_req, res) => {
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=UTF-8",
          ...(closeAfterResponse && { Connection: "close" }),
        });
        res.end("Ok.\n");
      },
    );
    const s: TestServer = {
      https,
      proxy: Net.createServer((downstream) => {
        const track = (socket: Net.Socket, other?: Net.Socket) => {
          s.sockets.add(socket);
          socket.once("close", () => s.sockets.delete(socket));
          socket.on("error", () => other?.destroy());
        };
        const entry =
          s.clientHellos.push(new Error("No complete ClientHello")) - 1;
        let received = Buffer.alloc(0);
        const readClientHello = (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
          try {
            const message = firstHandshakeMessage(received);
            if (message === undefined) {
              return;
            }
            s.clientHellos[entry] = parseClientHello(message);
          } catch (err) {
            s.clientHellos[entry] =
              err instanceof Error ? err : new Error(String(err));
          }
          downstream.off("data", readClientHello);
          if (stopAfterClientHello !== undefined) {
            stopHandshake(downstream, stopAfterClientHello);
          }
        };
        downstream.on("data", readClientHello);
        if (stopAfterClientHello !== undefined) {
          track(downstream);
          return;
        }
        const upstream = Net.connect(portOf(https), "127.0.0.1");
        track(downstream, upstream);
        track(upstream, downstream);
        downstream.pipe(upstream);
        upstream.pipe(downstream);
      }),
      sockets: new Set(),
      clientHellos: [],
    };
    servers.push(s);
    // once() rejects if the server emits "error" (a failed bind) first.
    https.listen(0, "127.0.0.1");
    await once(https, "listening");
    s.proxy.listen(0, "127.0.0.1");
    await once(s.proxy, "listening");
    return s;
  }

  // The proxy listens on 127.0.0.1. When localhost is also ::1, the
  // connection to ::1 is refused, and the client connects to 127.0.0.1.
  function urlOf(s: TestServer, host = defaultHost): string {
    return `https://${host}:${portOf(s.proxy)}`;
  }

  function createTlsClient(s: TestServer): ClickHouseClient {
    client = connections["tls option"](urlOf(s));
    return client;
  }

  // The options of tls.connect() for the address and the server name that
  // the clients send for a host: tls.connect() of Node.js sends a server
  // name only when it is given.
  const tlsTarget = (host: string): Tls.ConnectionOptions =>
    Net.isIP(host) === 0 ? { host, servername: host } : { host };

  // Resolves with the error of the client, or with undefined when the
  // handshake completes. A handshake that stalls fails after timeoutMs.
  function tlsHandshake(
    s: TestServer,
    options: Tls.ConnectionOptions,
    timeoutMs = 5_000,
  ): Promise<Error | undefined> {
    return new Promise((resolve) => {
      const socket = Tls.connect(
        {
          ...tlsTarget(defaultHost),
          port: portOf(s.proxy),
          ca: cert,
          ...options,
        },
        () => {
          socket.end();
          resolve(undefined);
        },
      );
      socket.on("error", resolve);
      socket.setTimeout(timeoutMs, () =>
        socket.destroy(new Error("TLS handshake timed out")),
      );
    });
  }

  // Makes the reference ClientHello: an HTTPS request with the default
  // options of the https module (which the client uses), from a new runtime
  // process that does not load the client. So a client that changes the TLS
  // defaults of its process (for example, tls.DEFAULT_ECDH_CURVE) cannot
  // change the reference too, and a runtime whose https module adds TLS
  // options (Bun 1.3 adds ALPN, OCSP and SCT) gives them to the reference
  // too. On Node.js, the reference sends TLS records of at most 512 bytes,
  // so that the proxy must join the ClientHello from several records (Bun
  // ignores setMaxSendFragment). The record size does not change the
  // ClientHello. The reference connects to host. The new process first sets
  // the TLS defaults of `defaults` (for example, tls.DEFAULT_ECDH_CURVE). env
  // and execArgv are the environment and the runtime options of the new
  // process.
  async function runtimeDefaultHandshake(
    s: TestServer,
    {
      defaults = {},
      env = process.env,
      host = defaultHost,
      execArgv = tlsExecArgv,
    }: {
      defaults?: Partial<typeof runtimeDefaults>;
      env?: NodeJS.ProcessEnv;
      host?: string;
      execArgv?: string[];
    } = {},
  ): Promise<void> {
    const script = [
      'const https = require("node:https");',
      'const tls = require("node:tls");',
      'const fs = require("node:fs");',
      "const [host, port, caPath, defaults] = process.argv.slice(1);",
      "Object.assign(tls, JSON.parse(defaults));",
      "class Agent extends https.Agent {",
      "  createConnection(...args) {",
      "    const socket = super.createConnection(...args);",
      "    socket.setMaxSendFragment?.(512);",
      "    return socket;",
      "  }",
      "}",
      "const request = https.get(",
      "  {",
      "    host,",
      "    port: Number(port),",
      "    ca: fs.readFileSync(caPath),",
      "    agent: new Agent(),",
      "    timeout: 5000,",
      "  },",
      "  (response) => response.resume(),",
      ");",
      'request.on("timeout", () =>',
      '  request.destroy(new Error("TLS handshake timed out")),',
      ");",
      'request.on("error", (err) => {',
      "  console.error(err);",
      "  process.exitCode = 1;",
      "});",
    ].join("\n");
    const child = ChildProcess.spawn(
      process.execPath,
      [
        ...execArgv,
        "-e",
        script,
        host,
        String(portOf(s.proxy)),
        Path.resolve(certsPath, "localhost.crt"),
        JSON.stringify(defaults),
      ],
      { stdio: ["ignore", "ignore", "pipe"], timeout: 10_000, env },
    );
    // The child can also write harmless warnings to stderr: only its exit
    // code tells whether the handshake failed.
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const [code] = await once(child, "close");
    expect(code, stderr).toBe(0);
  }

  // Runs pingWhileTheDefaultChanges() of the test's client module in a new
  // runtime process, with the environment env and the runtime options
  // execArgv. The process reads the stock value of tls.DEFAULT_ECDH_CURVE,
  // and sets it to firstDefault, and tls.DEFAULT_CIPHERS to ciphers, before
  // it loads the client. It loads the TypeScript sources with the Vite servers
  // that Vitest makes (createViteServer of vitest/node), a new server for each
  // load. It writes its report on a line that starts with the marker.
  async function clientProcess(
    s: TestServer,
    connection: Connection,
    firstDefault: string,
    lastDefault: string,
    otherServers: TestServer[],
    ciphers: string,
    env: NodeJS.ProcessEnv,
    execArgv: string[],
  ): Promise<
    ClientProcessReport & { stockDefault: string; ciphersSet: string }
  > {
    const marker = "CLIENT-PROCESS-REPORT ";
    const script = [
      'const tls = require("node:tls");',
      "const [clientModule, connection, url, firstDefault, lastDefault, otherUrls, ciphers] =",
      "  process.argv.slice(1);",
      "const stockDefault = tls.DEFAULT_ECDH_CURVE;",
      "tls.DEFAULT_ECDH_CURVE = firstDefault;",
      "tls.DEFAULT_CIPHERS = ciphers;",
      "// Bun keeps its TLS 1.3 suites in the value that it stores.",
      "const ciphersSet = tls.DEFAULT_CIPHERS;",
      "const servers = [];",
      "// Each load has its own Vite server, so it makes new module instances.",
      "const load = async () => {",
      '  const { createViteServer } = await import("vitest/node");',
      "  const server = await createViteServer({",
      "    configFile: false,",
      '    logLevel: "silent",',
      '    appType: "custom",',
      "    server: { middlewareMode: true, watch: null, hmr: false, ws: false },",
      "    optimizeDeps: { noDiscovery: true, include: [] },",
      "  });",
      "  servers.push(server);",
      "  return server.ssrLoadModule(clientModule);",
      "};",
      "load()",
      "  .then((m) =>",
      "    m.pingWhileTheDefaultChanges(",
      "      connection,",
      "      url,",
      "      stockDefault,",
      "      lastDefault,",
      "      JSON.parse(otherUrls),",
      "      load,",
      "    ),",
      "  )",
      "  .finally(() => Promise.all(servers.map((server) => server.close())))",
      "  .then((report) =>",
      `    console.log(${JSON.stringify(marker)} + JSON.stringify({ stockDefault, ciphersSet, ...report })),`,
      "  )",
      "  .catch((err) => {",
      "    console.error(err);",
      "    process.exitCode = 1;",
      "  });",
    ].join("\n");
    const child = ChildProcess.spawn(
      process.execPath,
      [
        ...execArgv,
        "-e",
        script,
        Path.resolve(
          "packages/client-node/__tests__/utils/post_quantum_tls_clients.ts",
        ),
        connection,
        urlOf(s),
        firstDefault,
        lastDefault,
        JSON.stringify(otherServers.map((o) => urlOf(o))),
        ciphers,
      ],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, env },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const [code] = await once(child, "close");
    expect(code, stderr).toBe(0);
    const line = stdout.split("\n").find((l) => l.startsWith(marker));
    expect(line, stdout).toBeDefined();
    return JSON.parse(line?.slice(marker.length) ?? "null");
  }

  // An OpenSSL config file that sets the default groups of OpenSSL to
  // groups, as a later OpenSSL release can change them. Node.js reads it from
  // --openssl-config (or OPENSSL_CONF) when it starts, and uses these
  // groups for the stock default of tls.DEFAULT_ECDH_CURVE ("auto"). Node.js
  // reads the nodejs_conf section, or the openssl_conf section with
  // --openssl-shared-config. Bun reads no OpenSSL config.
  let configDir: string | undefined;
  afterAll(() => {
    if (configDir !== undefined) {
      Fs.rmSync(configDir, { recursive: true, force: true });
    }
  });
  function opensslConfigWithGroups(groups: string): string {
    configDir ??= Fs.mkdtempSync(Path.join(Os.tmpdir(), "pq-tls-test-"));
    const file = Path.join(
      configDir,
      `groups-${groups.replace(/:/g, "_")}.cnf`,
    );
    Fs.writeFileSync(
      file,
      [
        "nodejs_conf = node_init",
        "openssl_conf = node_init",
        "[node_init]",
        "ssl_conf = ssl_init",
        "[ssl_init]",
        "system_default = tls_defaults",
        "[tls_defaults]",
        `Groups = ${groups}`,
        "",
      ].join("\n"),
    );
    return file;
  }

  // The cached results of stockDefaults() and trustStoreError(). A
  // failure is not kept, so that a test that runs again (a retry in CI) tries
  // again.
  function cached<T>(make: () => Promise<T>): () => Promise<T> {
    let result: Promise<T> | undefined;
    return () => {
      result ??= make().catch((err: unknown) => {
        result = undefined;
        throw err;
      });
      return result;
    };
  }

  // The TLS defaults of runtimeDefaults in a new runtime process that does
  // not load the client.
  const stockDefaults = cached(async (): Promise<typeof runtimeDefaults> => {
    const child = ChildProcess.spawn(
      process.execPath,
      [
        ...tlsExecArgv,
        "-e",
        [
          'const tls = require("node:tls");',
          `const names = ${JSON.stringify(Object.keys(runtimeDefaults))};`,
          "process.stdout.write(",
          "  JSON.stringify(Object.fromEntries(names.map((n) => [n, tls[n]]))),",
          ");",
        ].join("\n"),
      ],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const [code] = await once(child, "close");
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout);
  });
  const processDefaults = () =>
    Object.fromEntries(
      Object.keys(runtimeDefaults).map((n) => [
        n,
        (Tls as unknown as Record<string, unknown>)[n],
      ]),
    );

  // The code of the error of a TLS connection to the test server with the
  // trust store of the process (no ca option), or undefined when the
  // connection succeeds: a client with no tls option gets the same result.
  // Usually the process does not trust the test certificate, but a trust
  // setting of the system or the environment (for example,
  // NODE_EXTRA_CA_CERTS) can add it.
  const trustStoreError = cached(async (): Promise<string | undefined> => {
    const s = await startServer("X25519");
    try {
      const err = await tlsHandshake(s, { ca: undefined });
      if (err === undefined) {
        return undefined;
      }
      if (!("code" in err) || typeof err.code !== "string") {
        throw err;
      }
      return err.code;
    } finally {
      await stopTemporaryServer(s);
    }
  });

  // Resolves with undefined when the server reports no TLS error in time,
  // and at once when the server cannot report one.
  function nextTlsClientError(s: TestServer): Promise<Error | undefined> {
    if (!serverReportsTlsErrors) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), 5_000);
      s.https.once("tlsClientError", (err: Error) => {
        clearTimeout(timer);
        resolve(err);
      });
    });
  }

  function onlyClientHello(s: TestServer): ClientHello {
    expect(s.clientHellos).toHaveLength(1);
    const [hello] = s.clientHellos;
    if (hello === undefined || hello instanceof Error) {
      throw hello ?? new Error("No ClientHello");
    }
    return hello;
  }

  const hex = (codes: number[]): string =>
    codes.map((code) => `0x${code.toString(16).padStart(4, "0")}`).join(", ");

  // The placements of the table, with no TLS, so that every runtime checks
  // them: a version text that is not "major.minor.patch", and another
  // runtime, give undefined, never "no".
  it.each([
    [{ node: "22.24.0", openssl: "3.5.10" }, true],
    [{ node: "22.19.0", openssl: "3.5.0" }, true],
    [{ node: "22.24.0", openssl: "3.4.8" }, false],
    [{ node: "22.19.0", openssl: "3.0.17" }, false],
    [{ node: "22.13.0", openssl: "3.0.15+quic" }, false],
    [{ node: "22.24.0", openssl: "3.6.0-dev" }, undefined],
    [{ node: "22.24.0", openssl: "3.5" }, undefined],
    [{ node: "22.24.0", openssl: "" }, undefined],
    [{ node: "22.24.0" }, undefined],
    [{ node: "24.3.0", openssl: "1.1.0", bun: "1.4.1" }, true],
    [{ node: "24.3.0", openssl: "1.1.0", bun: "1.4.0" }, false],
    [{ node: "24.3.0", openssl: "1.1.0", bun: "1.4.6-canary.1" }, undefined],
    [{ node: "24.3.0", openssl: "1.1.0", bun: "" }, undefined],
    [{ node: "24.2.0", openssl: "3.5.0", deno: "2.5.0" }, undefined],
    [{ node: "24.2.0", openssl: "3.5.0", electron: "39.0.0" }, undefined],
    [{ openssl: "3.5.0" }, undefined],
  ])("should place %j in the table of hybrid support as %s", (v, supported) => {
    expect(hybridSupportOfRuntime(v).supported).toBe(supported);
  });

  // The tests below compare the ClientHellos that the proxy records. These
  // tests check the recorder: they send group lists whose key shares follow
  // from the documented rules of the TLS library, so that the expected values
  // do not come from the parser.
  // - OpenSSL (Node.js) sends a key share for each group with the prefix "*".
  //   With no "*" in the list, it sends a key share for the first group
  //   (SSL_CTX_set1_groups_list(3)). OpenSSL 3.5 added the "*" prefix and
  //   X25519MLKEM768: the table says "yes" for exactly these releases.
  // - BoringSSL (Bun) has no "*" prefix. It sends a key share for the first
  //   group, and for the first group of the other kind (post-quantum or
  //   classical) in the list (ssl/extensions.cc). Bun 1.4.0 and later know
  //   X25519MLKEM768.
  // - The key shares come in the order of the groups (RFC 8446, section
  //   4.2.8).
  // Each case first makes a connection with another list, so that a recorder
  // that mixes up the connections fails. A recorder that returns the offered
  // groups as the key shares, only the first group or the first key share,
  // or the key shares in another order, fails too. The OpenSSL cases also
  // have a group that no other test names (ffdhe2048), and a case with four
  // key shares.
  describe.runIf(clientHonorsEcdhCurve)("ClientHello recorder", () => {
    const openSsl35 = !isBun && hybridSupport.supported !== false;
    const cases = [
      {
        library: "OpenSSL",
        runs: !isBun,
        ecdhCurve: "P-256:X25519:ffdhe2048",
        groups: [P256, X25519, ffdhe2048],
        keyShares: [P256],
      },
      {
        library: "OpenSSL 3.5",
        runs: openSsl35,
        ecdhCurve: "X25519MLKEM768:*X25519:P-256",
        groups: [X25519MLKEM768, X25519, P256],
        keyShares: [X25519],
      },
      {
        library: "OpenSSL 3.5",
        runs: openSsl35,
        ecdhCurve: "*X25519:*P-256",
        groups: [X25519, P256],
        keyShares: [X25519, P256],
      },
      {
        library: "OpenSSL 3.5",
        runs: openSsl35,
        ecdhCurve: "*X25519:*P-256:*P-384:*ffdhe2048",
        groups: [X25519, P256, P384, ffdhe2048],
        keyShares: [X25519, P256, P384, ffdhe2048],
      },
      {
        library: "BoringSSL",
        runs: isBun,
        ecdhCurve: "P-256:X25519:P-384",
        groups: [P256, X25519, P384],
        keyShares: [P256],
      },
      {
        library: "BoringSSL",
        runs: isBun,
        ecdhCurve: "X25519:P-256:X25519MLKEM768:P-384",
        groups: [X25519, P256, X25519MLKEM768, P384],
        keyShares: [X25519, X25519MLKEM768],
      },
      {
        library: "BoringSSL",
        runs: isBun,
        ecdhCurve: "X25519MLKEM768:P-256:X25519",
        groups: [X25519MLKEM768, P256, X25519],
        keyShares: [X25519MLKEM768, P256],
      },
    ];
    for (const { library, runs, ecdhCurve, groups, keyShares } of cases) {
      it.runIf(runs)(
        `should record the groups and key shares of a ClientHello (${library}, ecdhCurve ${ecdhCurve})`,
        async () => {
          const s = await startServer("X25519");
          expect(
            await tlsHandshake(s, { ecdhCurve: "X25519" }),
          ).toBeUndefined();
          expect(await tlsHandshake(s, { ecdhCurve })).toBeUndefined();
          expect(groupsOf(s.clientHellos)).toEqual([
            { groups: [X25519], keyShares: [X25519] },
            { groups, keyShares },
          ]);
        },
      );
    }

    // The other fields of the ClientHello, from options of tls.connect()
    // whose values follow from the documentation of the option, in an order
    // that is not sorted. TLS 1.2 is the highest version with no
    // supported_versions extension (RFC 8446, section 4.2.1). The cipher
    // suites leave out TLS_EMPTY_RENEGOTIATION_INFO_SCSV (0x00ff), which
    // OpenSSL 3.0 adds; BoringSSL (Bun) always sends its three TLS 1.3 suites.
    // The ALPN case adds one extension type, and SSL_OP_NO_TICKET removes the
    // session_ticket extension (35).
    it("should record the TLS versions, cipher suites, signature schemes, ALPN protocols, server name and extension types of a ClientHello", async () => {
      const s = await startServer("X25519", { stopAfterClientHello: "close" });
      const cases: Array<[Tls.ConnectionOptions, Partial<ClientHello>]> = [
        [{}, { serverName: "localhost" }],
        [{ minVersion: "TLSv1.3" }, { versions: [0x0304] }],
        [{ minVersion: "TLSv1.2", maxVersion: "TLSv1.2" }, { versions: [] }],
        [
          { sigalgs: "rsa_pss_rsae_sha256:ecdsa_secp256r1_sha256" },
          { signatureSchemes: [0x0804, 0x0403] },
        ],
        [{ ALPNProtocols: ["http/1.1", "h2"] }, { alpn: ["http/1.1", "h2"] }],
        [{ servername: "example.test" }, { serverName: "example.test" }],
        [{ secureOptions: Crypto.constants.SSL_OP_NO_TICKET }, {}],
        [
          {
            minVersion: "TLSv1.2",
            ciphers:
              "TLS_AES_128_GCM_SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256",
          },
          {},
        ],
      ];
      for (const [options] of cases) {
        expect(await tlsHandshake(s, options)).toBeInstanceOf(Error);
      }
      expect(s.clientHellos).toEqual(
        cases.map(([, fields]) => expect.objectContaining(fields)),
      );
      const hellos = s.clientHellos.map((e) => {
        if (e instanceof Error) {
          throw e;
        }
        return e;
      });
      const [byDefault, , , , withAlpn, , withoutTicket, withCiphers] = hellos;
      const added = (hello?: ClientHello) =>
        hello?.extensions.filter((t) => !byDefault?.extensions.includes(t));
      expect(added(withAlpn)).toEqual([16]);
      expect(byDefault?.extensions).toContain(35);
      expect(withoutTicket?.extensions).toEqual(
        byDefault?.extensions.filter((t) => t !== 35),
      );
      expect(withCiphers?.cipherSuites.filter((c) => c !== 0x00ff)).toEqual(
        isBun
          ? [0x1301, 0x1302, 0x1303, 0xc02c, 0xc02b]
          : [0x1301, 0xc02c, 0xc02b],
      );
    });

    // The recorder has an entry for each connection, in the order of the
    // connections: a ClientHello that comes in two parts with a pause between
    // them, a connection that does not start with TLS, and a connection that
    // sends nothing are entries too. The ClientHello in two parts is the
    // default ClientHello of the runtime, so it must equal the last entry.
    it("should record an entry for each connection, also one with no ClientHello", async () => {
      const capture = Net.createServer();
      capture.listen(0, "127.0.0.1");
      await once(capture, "listening");
      const [hello] = await Promise.all([
        new Promise<Buffer>((resolve, reject) =>
          capture.once("connection", (socket: Net.Socket) => {
            let received = Buffer.alloc(0);
            socket.on("data", (chunk: Buffer) => {
              received = Buffer.concat([received, chunk]);
              try {
                if (firstHandshakeMessage(received) !== undefined) {
                  socket.destroy();
                  resolve(received);
                }
              } catch (err) {
                reject(err);
              }
            });
          }),
        ),
        new Promise<void>((resolve) =>
          Tls.connect({ ...tlsTarget(defaultHost), port: portOf(capture) })
            .on("error", () => resolve())
            .on("close", () => resolve()),
        ),
      ]);
      await closeServer(capture);
      const s = await startServer("X25519", { stopAfterClientHello: "close" });
      const open = (): Promise<Net.Socket> =>
        new Promise((resolve, reject) => {
          const socket = Net.connect(portOf(s.proxy), "127.0.0.1", () =>
            resolve(socket),
          );
          socket.on("error", reject);
        });
      const inParts = await open();
      inParts.write(hello.subarray(0, 100));
      await sleep(100);
      inParts.write(hello.subarray(100));
      const noTls = await open();
      noTls.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
      const silent = await open();
      try {
        expect(await tlsHandshake(s, {})).toBeInstanceOf(Error);
        await waitForLateConnections();
        const entries = s.clientHellos.map((e) =>
          e instanceof Error ? e.message : e,
        );
        expect(entries).toEqual([
          entries[3],
          "A TLS record before the end of the ClientHello is not a handshake record",
          "No complete ClientHello",
          expect.objectContaining({ groups: expect.arrayContaining([X25519]) }),
        ]);
      } finally {
        for (const socket of [inParts, noTls, silent]) {
          socket.destroy();
        }
      }
    });
  });

  // The tests of X25519MLKEM768 below need a test server with that group,
  // which a runtime without it cannot make. So the table is checked against
  // the default ClientHello of the runtime, which every runtime can send.
  it("should offer X25519MLKEM768 by default exactly on the runtimes that the table marks", async () => {
    const s = await startServer("X25519");
    await runtimeDefaultHandshake(s);
    const hello = onlyClientHello(s);
    const offered = {
      hybridGroups: hello.groups.filter((group) =>
        hybridGroups.includes(group),
      ),
      hybridKeyShare: hello.keyShares.includes(X25519MLKEM768),
    };
    expect(
      offered,
      `The table in hybridSupportOfRuntime() says that ${hybridSupport.runtime} ` +
        `${hybridSupport.supported ? "offers" : "does not offer"} X25519MLKEM768 ` +
        `by default, but its default ClientHello offers the groups ` +
        `[${hex(hello.groups)}] with key shares for [${hex(hello.keyShares)}]. ` +
        `Update the table, or check the TLS configuration of the runtime ` +
        `(for example, an OpenSSL config file that changes the default groups).`,
    ).toEqual(
      hybridSupport.supported
        ? {
            hybridGroups: expect.arrayContaining([X25519MLKEM768]),
            hybridKeyShare: true,
          }
        : { hybridGroups: [], hybridKeyShare: false },
    );
  });

  // The connections of the client module (see `connections` there).
  // pingError() gives the code of the error of a ping to a server that
  // accepts the client's groups, or undefined for a successful ping. With no
  // tls option, the client uses the trust store of the process, which
  // usually does not trust the test certificate: then the ping fails at the
  // certificate check, after the ClientHello.
  const entry = (
    connection: Connection,
    pingError: () => Promise<string | undefined> = () =>
      Promise.resolve(undefined),
  ) => ({
    connection,
    create: (s: TestServer, host = defaultHost): ClickHouseClient => {
      client = connections[connection](urlOf(s, host));
      return client;
    },
    pingError,
  });
  // Each entry for each host of `hosts`.
  const byHost = <T extends object>(
    entries: T[],
  ): Array<T & { host: string }> =>
    entries.flatMap((e) => hosts.map((host) => ({ ...e, host })));
  const clients = [
    entry("tls option"),
    entry("mutual tls option"),
    entry("custom http_agent"),
  ];
  const urlOnly = entry("https:// URL and no tls option", trustStoreError);
  const clientsAndUrlOnly = [...clients, urlOnly];
  const expectedPing = (code: string | undefined) =>
    code === undefined
      ? { success: true }
      : { success: false, error: expect.objectContaining({ code }) };

  // The client must offer the default groups of the runtime, not a fixed
  // list, so that it gets the groups that later OpenSSL releases add. It
  // must also leave the TLS defaults of the process (tls.DEFAULT_ECDH_CURVE,
  // DEFAULT_MIN_VERSION, DEFAULT_MAX_VERSION, DEFAULT_CIPHERS) as they are:
  // a client that replaces one with an equal value offers the same
  // ClientHello, but changes the TLS settings of all other code of the
  // process, and a client that writes another value changes them too.
  it.each(byHost(clientsAndUrlOnly))(
    "should offer the same ClientHello as a plain https.get() with the default options ($connection, $host)",
    async ({ create, pingError, host }) => {
      const code = await pingError();
      const s = await startServer("X25519");
      await runtimeDefaultHandshake(s, { host });
      const c = create(s, host);
      const result = await pingAndWait(c);
      // Checked first, so that a failure shows the groups.
      expect(s.clientHellos).toHaveLength(2);
      const [runtimeDefault, fromClient] = s.clientHellos;
      expect(runtimeDefault).not.toBeInstanceOf(Error);
      expect(fromClient).toEqual(runtimeDefault);
      expect(result).toEqual(expectedPing(code));
      await c.close();
      expect(processDefaults()).toEqual(await stockDefaults());
    },
  );

  // A client with a fixed copy of today's TLS defaults (groups, cipher
  // suites, TLS versions) offers the same ClientHello as the runtime until a
  // default changes. So this test changes the defaults of the process in the
  // test process, after it creates the client, and in the reference process.
  // The runtime reads the defaults at each new connection. The reference
  // must then show the change: by the key share rules of the recorder tests,
  // a key share for the first group only; the TLS 1.2 cipher suites of the
  // change; only TLS 1.3 with a TLS 1.3 minimum; no supported_versions
  // extension with a TLS 1.2 maximum (then the server accepts only TLS 1.2).
  // The clients connect by each host of `hosts`.
  describe.runIf(clientHonorsEcdhCurve)("with a changed default", () => {
    const changes = [
      {
        change: "groups and cipher suites",
        defaults: {
          DEFAULT_ECDH_CURVE: "P-384:P-256:X25519",
          DEFAULT_MIN_VERSION: "TLSv1.2" as const,
          DEFAULT_CIPHERS:
            "TLS_AES_256_GCM_SHA384:TLS_AES_128_GCM_SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256",
        },
        reference: (hello: ClientHello) => ({
          groups: hello.groups,
          keyShares: hello.keyShares,
          tls12CipherSuites: hello.cipherSuites.filter((c) => c > 0x1303),
        }),
        expected: {
          groups: [P384, P256, X25519],
          keyShares: [P384],
          tls12CipherSuites: [0xc02c, 0xc02b],
        },
      },
      {
        change: "TLS 1.3 minimum",
        defaults: { DEFAULT_MIN_VERSION: "TLSv1.3" as const },
        reference: (hello: ClientHello) => ({ versions: hello.versions }),
        expected: { versions: [0x0304] },
      },
      {
        change: "TLS 1.2 maximum",
        defaults: {
          DEFAULT_MIN_VERSION: "TLSv1.2" as const,
          DEFAULT_MAX_VERSION: "TLSv1.2" as const,
        },
        tlsVersion: "TLSv1.2" as const,
        reference: (hello: ClientHello) => ({ versions: hello.versions }),
        expected: { versions: [] },
      },
    ];
    it.each(
      byHost(
        changes.flatMap((c) =>
          clientsAndUrlOnly.map((e) => ({ tlsVersion: undefined, ...c, ...e })),
        ),
      ),
    )(
      "should offer the same ClientHello as a plain https.get() ($change, $connection, $host)",
      async ({
        create,
        pingError,
        host,
        defaults,
        tlsVersion,
        reference,
        expected,
      }) => {
        const code = await pingError();
        const s = await startServer("X25519", { tlsVersion });
        await runtimeDefaultHandshake(s, { defaults, host });
        const c = create(s, host);
        Object.assign(Tls, defaults);
        const result = await pingAndWait(c);
        expect(s.clientHellos).toHaveLength(2);
        const [fromReference, fromClient] = s.clientHellos;
        if (fromReference === undefined || fromReference instanceof Error) {
          throw fromReference ?? new Error("No ClientHello");
        }
        expect(reference(fromReference)).toEqual(expected);
        expect(fromClient).toEqual(fromReference);
        expect(result).toEqual(expectedPing(code));
      },
    );
  });

  // A client must also keep a default that the application sets before it loads
  // or first uses the client: a client that resets the default, or reads it
  // once and keeps it, passes the test above. In this test process, the Vitest
  // setup file loads the client, and the tests above use it, before a test
  // changes the default. So this test runs the client in a new runtime process
  // that sets the default before it loads the client. There, the clients ping
  // while the default changes (see pingWhileTheDefaultChanges()), to a server
  // that closes the connection after each response, so that each ping makes a
  // new connection. Each ClientHello must have the groups of the default at the
  // time of its ping, and the default must stay as the process set it, also
  // after the clients close. On Node.js, the process has an OpenSSL config that
  // changes the stock default groups, so that a client with a fixed copy of
  // today's groups for the stock default fails. The config is on the command
  // line (--openssl-config), which wins over an OpenSSL config in NODE_OPTIONS.
  // The process also sets a cipher default (tls.DEFAULT_CIPHERS) before it
  // loads the client, and the ClientHellos and the default after the clients
  // close must keep it. The process trusts the test certificate
  // (NODE_EXTRA_CA_CERTS), so that also a client with no tls option completes
  // its handshakes there; a second run of that client has the trust store of
  // this process. The references come from plain https.get() requests in new
  // processes with the same environment. With the stock default, and again with
  // the last default, the process also pings other servers: a server for each
  // way to stop the handshake after the ClientHello (with a request timeout of
  // 1 s for a stall; on Bun, with no stall: see the stop-mode test), where the
  // hybrid tests run a server that refuses the client's groups, and two servers
  // that select P-256 (with TLS 1.3 and with TLS 1.2), which both defaults
  // offer, where the test server can select it. The process ends only when the
  // timers of the clients have run, so that the count of these servers also has
  // a connection that a client starts later. For a timer that does not keep the
  // process alive (unref()), the process waits 250 ms after its last ping.
  describe.runIf(clientHonorsEcdhCurve)(
    "with a default that is set before the client is loaded",
    () => {
      const firstDefault = "P-384:P-256:X25519";
      const lastDefault = "P-256:X25519:P-384";
      const ciphers =
        "TLS_AES_256_GCM_SHA384:TLS_AES_128_GCM_SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256";
      it.each([
        ...clientsAndUrlOnly.map((e) => ({ ...e, trust: "test certificate" })),
        { ...urlOnly, trust: "trust store of the process" },
      ])(
        "should offer the default groups at the time of each ping and keep the default ($connection, trust: $trust)",
        async ({ connection, pingError, trust }) => {
          // With the trust store of the process, a client with no tls option
          // fails at the certificate check, and a connection that it starts
          // later after that failure is counted too.
          const code =
            trust === "test certificate" ? undefined : await pingError();
          const stockDefault = (await stockDefaults()).DEFAULT_ECDH_CURVE;
          // The other servers, and whether their pings succeed.
          const otherServers: Array<{ s: TestServer; connects: boolean }> = [];
          for (const stop of stopModes) {
            if (!isBun || stop !== "stall") {
              otherServers.push({
                s: await startServer("X25519", { stopAfterClientHello: stop }),
                connects: false,
              });
            }
          }
          if (runHybridTests) {
            const group = await groupNotOfferedByDefault();
            otherServers.push({
              s: await startServer(group.name),
              connects: false,
            });
          }
          // The new process has the TLS options of this process (for
          // example, a TLS 1.3 minimum).
          const allowsTls12 = ["TLSv1", "TLSv1.1", "TLSv1.2"].includes(
            runtimeDefaults.DEFAULT_MIN_VERSION,
          );
          if (serverHonorsEcdhCurve) {
            for (const tlsVersion of allowsTls12
              ? (["TLSv1.3", "TLSv1.2"] as const)
              : (["TLSv1.3"] as const)) {
              otherServers.push({
                s: await startServer("P-256", { tlsVersion }),
                connects: code === undefined,
              });
            }
          }
          const s = await startServer("X25519", { closeAfterResponse: true });
          const opensslConfig = opensslConfigWithGroups("X25519:P-521:P-256");
          const env = {
            ...process.env,
            OPENSSL_CONF: opensslConfig,
            ...(code === undefined && {
              NODE_EXTRA_CA_CERTS: Path.resolve(certsPath, "localhost.crt"),
            }),
          };
          // Bun reads no OpenSSL config, and has no --openssl-config option.
          const execArgv = isBun
            ? tlsExecArgvWithoutConfig
            : [
                ...tlsExecArgvWithoutConfig,
                `--openssl-config=${opensslConfig}`,
              ];
          for (const DEFAULT_ECDH_CURVE of [
            firstDefault,
            undefined,
            lastDefault,
          ]) {
            await runtimeDefaultHandshake(s, {
              defaults: {
                ...(DEFAULT_ECDH_CURVE !== undefined && { DEFAULT_ECDH_CURVE }),
                DEFAULT_CIPHERS: ciphers,
              },
              env,
              execArgv,
            });
          }
          const report = await clientProcess(
            s,
            connection,
            firstDefault,
            lastDefault,
            otherServers.map((o) => o.s),
            ciphers,
            env,
            execArgv,
          );
          expect(s.clientHellos).toHaveLength(9);
          const [first, stock, last, ...fromClient] = s.clientHellos;
          expect(groupsOf([first, last])).toEqual([
            { groups: [P384, P256, X25519], keyShares: [P384] },
            { groups: [P256, X25519, P384], keyShares: [P256] },
          ]);
          expect(stock).toEqual(
            isBun
              ? expect.objectContaining({ groups: expect.any(Array) })
              : expect.objectContaining({
                  groups: [X25519, P521, P256],
                  keyShares: [X25519],
                }),
          );
          // The second and the third ping of the first client resume the
          // session of its first ping: their ClientHellos also have the
          // extensions of a resumption, which the comparison leaves out. A
          // new client has no session to resume.
          const resumed = new Set([1, 2]);
          expect(
            fromClient.map((hello, i) =>
              resumed.has(i) && !(hello instanceof Error)
                ? {
                    ...hello,
                    extensions: hello.extensions.filter(
                      (t) => !resumptionExtensions.includes(t),
                    ),
                  }
                : hello,
            ),
          ).toEqual([first, stock, last, last, last, stock]);
          for (const { s: other } of otherServers) {
            expect(other.clientHellos).toEqual([stock, last]);
          }
          const ping =
            code === undefined ? { success: true } : { success: false, code };
          expect(report).toEqual({
            stockDefault,
            ciphersSet: expect.stringContaining(
              "ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256",
            ),
            pings: [
              { ...ping, defaultEcdhCurve: firstDefault },
              { ...ping, defaultEcdhCurve: stockDefault },
              { ...ping, defaultEcdhCurve: lastDefault },
              { ...ping, defaultEcdhCurve: lastDefault },
              { ...ping, defaultEcdhCurve: lastDefault },
              { ...ping, defaultEcdhCurve: stockDefault },
            ],
            others: [stockDefault, lastDefault].flatMap((defaultEcdhCurve) =>
              otherServers.map(({ connects }) =>
                expect.objectContaining({
                  success: connects,
                  defaultEcdhCurve,
                }),
              ),
            ),
            defaultAfterClose: lastDefault,
            ciphersAfterClose: report.ciphersSet,
          });
        },
      );
    },
  );

  // Checks the ways to stop the handshake of the test below: tls.connect()
  // gets the error of the stop mode, and the server records the ClientHello.
  // So a close sends no alert, and an alert comes after the ClientHello.
  it.each(stopModes)(
    "should stop the handshake after the ClientHello (%s)",
    async (stop) => {
      const s = await startServer("X25519", { stopAfterClientHello: stop });
      const error = await tlsHandshake(s, {}, 1_000);
      // A close and a TCP reset both give ECONNRESET, but only the reset
      // comes from a failed read.
      const expected = {
        close: [
          expect.objectContaining({ code: "ECONNRESET" }),
          expect.not.objectContaining({ syscall: "read" }),
        ],
        reset: [
          expect.objectContaining({ code: "ECONNRESET", syscall: "read" }),
        ],
        http: [
          expect.objectContaining({
            code: expect.stringMatching(/WRONG_VERSION_NUMBER$/),
          }),
        ],
        stall: [
          expect.objectContaining({ message: "TLS handshake timed out" }),
        ],
      }[stop as string] ?? [
        expect.objectContaining({
          code: expect.stringMatching(
            new RegExp(`_ALERT_${stop.toUpperCase()}$`),
          ),
        }),
      ];
      // Bun before 1.4.0 reports other errors (see bunClientBefore140), so
      // there only the ClientHello is checked.
      if (!bunClientBefore140) {
        for (const matcher of expected) {
          expect(error).toEqual(matcher);
        }
      }
      onlyClientHello(s);
    },
  );

  // A client that tries again after the server stops the handshake can make
  // a second connection with other groups. A client that changes its groups
  // after a failed handshake offers other groups at its next ping, so the
  // same client pings each server twice (a stall once, to save time). The
  // clients connect by each host of `hosts` (a stall only by the first). They
  // have a request timeout of 1 s, which ends a stalled handshake.
  // Bun's client does not end a stalled TLS handshake at its request
  // timeout, so on Bun the test leaves out the stall.
  it.each(clientsAndUrlOnly)(
    "should not connect again when the server stops the handshake after the ClientHello ($connection)",
    async ({ connection }) => {
      const pings: Array<{
        stop: string;
        s: TestServer;
        results: Array<Awaited<ReturnType<ClickHouseClient["ping"]>>>;
      }> = [];
      for (const stop of stopModes) {
        if (isBun && stop === "stall") {
          continue;
        }
        for (const host of stop === "stall" ? [defaultHost] : hosts) {
          const s = await startServer("X25519", { stopAfterClientHello: stop });
          const c = connections[connection](urlOf(s, host), {
            request_timeout: 1_000,
          });
          try {
            const results = [await c.ping()];
            if (stop !== "stall") {
              results.push(await c.ping());
            }
            pings.push({ stop: `${stop}, ${host}`, s, results });
          } finally {
            await c.close();
          }
        }
      }
      await waitForLateConnections();
      for (const { stop, s, results } of pings) {
        const [first] = s.clientHellos;
        expect(first, stop).not.toBeInstanceOf(Error);
        expect(s.clientHellos, stop).toEqual(results.map(() => first));
        expect(results, stop).toEqual(
          results.map(() => ({ success: false, error: expect.any(Error) })),
        );
      }
    },
  );

  // The default ClientHello of the runtime for host, from a new process.
  async function defaultClientHello(host = defaultHost): Promise<ClientHello> {
    const s = await startServer("X25519");
    await runtimeDefaultHandshake(s, { host });
    const reference = onlyClientHello(s);
    await stopTemporaryServer(s);
    return reference;
  }

  // A server can select each group that the client offers: a group with a
  // key share in the ClientHello, or another group with a
  // HelloRetryRequest, in the same connection. A TLS 1.2 server can select a
  // classical elliptic curve. With each of these servers, the client must
  // complete the handshake in one connection, and its ping must get the
  // response. The test takes the groups and the TLS versions from the
  // reference ClientHello, so that a TLS configuration of the runtime (for
  // example, a TLS 1.3 minimum) gives the same cases to the client. It
  // leaves out a group with no name in groupNames, because it cannot give
  // that group to a test server, and a warning names it. The comparisons
  // with the reference still check that the client offers it. Bun's test
  // server ignores its ecdhCurve option before Bun 1.4.4, so the test does
  // not run there.
  describe.runIf(serverHonorsEcdhCurve)(
    "with a server that selects one group",
    () => {
      it.each(byHost(clientsAndUrlOnly))(
        "should connect in one connection with each group of the default ClientHello, and with TLS 1.2 ($connection, $host)",
        async ({ connection, pingError, host }) => {
          const code = await pingError();
          const reference = await defaultClientHello(host);
          // With no supported_versions extension, TLS 1.2 is the highest
          // version (RFC 8446, section 4.2.1).
          const versions =
            reference.versions.length > 0 ? reference.versions : [0x0303];
          const selecting: Array<{ label: string; s: TestServer }> = [];
          const unnamed: number[] = [];
          for (const group of reference.groups) {
            const name = groupNames.get(group);
            if (name === undefined) {
              unnamed.push(group);
              continue;
            }
            if (versions.includes(0x0304)) {
              selecting.push({
                label: `TLS 1.3, ${name}`,
                s: await startServer(name),
              });
            }
            if (versions.includes(0x0303) && ellipticCurves.includes(group)) {
              selecting.push({
                label: `TLS 1.2, ${name}`,
                s: await startServer(name, { tlsVersion: "TLSv1.2" }),
              });
            }
          }
          expect(selecting.length).toBeGreaterThan(0);
          if (unnamed.length > 0) {
            console.warn(
              `No test server selects the groups [${hex(unnamed)}] of the ` +
                `default ClientHello: add their names to groupNames.`,
            );
          }
          const results = [];
          for (const { s } of selecting) {
            const c = connections[connection](urlOf(s, host));
            try {
              results.push(await c.ping());
            } finally {
              await c.close();
            }
          }
          await waitForLateConnections();
          for (const [i, { label, s }] of selecting.entries()) {
            expect(s.clientHellos, label).toEqual([reference]);
            expect(results[i], label).toEqual(expectedPing(code));
          }
        },
      );
    },
  );

  // A group that the test server can use alone and that the runtime does
  // not offer by default, from the reference ClientHello: a TLS
  // configuration of the system can add groups to the defaults.
  async function groupNotOfferedByDefault(): Promise<{
    name: string;
    code: number;
  }> {
    const reference = await defaultClientHello();
    const group = refusalGroups.find(
      ({ code }) => !reference.groups.includes(code),
    );
    if (group === undefined) {
      throw new Error(
        `The runtime offers each group of [${refusalGroups.map(({ name }) => name).join(", ")}] ` +
          `by default (default groups: [${hex(reference.groups)}]). ` +
          `Add a group that the test server can use to refusalGroups.`,
      );
    }
    return group;
  }

  describe.runIf(runHybridTests)("X25519MLKEM768", () => {
    // One TLS connection with a key share for X25519MLKEM768: a client that
    // offers the hybrid group with no key share for it gets a
    // HelloRetryRequest, and a client that first tries another group makes a
    // second connection.
    it.each(byHost(clients))(
      "should connect to a server that accepts only X25519MLKEM768 in one TLS connection with a X25519MLKEM768 key share ($connection, $host)",
      async ({ create, host }) => {
        const s = await startServer("X25519MLKEM768");
        expect(await pingAndWait(create(s, host))).toEqual({ success: true });
        expect(s.clientHellos).toEqual([
          expect.objectContaining({
            keyShares: expect.arrayContaining([X25519MLKEM768]),
          }),
        ]);
      },
    );

    // The server accepts no group that the client offers by default. A
    // client that then tries again with another group (for example, only
    // X25519) makes a second TLS connection and can lose the post-quantum
    // key exchange with a server that refuses the hybrid ClientHello.
    // The same client pings twice: a client that changes its groups after
    // the refusal (for example, to the group of the server) offers other
    // groups at the second ping.
    it.each(byHost(clientsAndUrlOnly))(
      "should not try other groups when the server refuses the default groups ($connection, $host)",
      async ({ create, host }) => {
        const group = await groupNotOfferedByDefault();
        const s = await startServer(group.name);
        const c = create(s, host);
        const results = [await c.ping(), await pingAndWait(c)];
        // Checked first: a client that offers this group connects, and then
        // the test fails here, not at the ping result.
        const [first] = s.clientHellos;
        expect(first).toEqual(
          expect.objectContaining({
            groups: expect.not.arrayContaining([group.code]),
            keyShares: expect.arrayContaining([X25519MLKEM768]),
          }),
        );
        expect(s.clientHellos).toEqual([first, first]);
        expect(results).toEqual([
          { success: false, error: expect.any(Error) },
          { success: false, error: expect.any(Error) },
        ]);
      },
    );

    // Makes sure that the X25519MLKEM768 server of the tests above does not
    // accept a classical group, so that those tests cannot pass for another
    // reason.
    it("should refuse a client that offers only X25519 on a server that accepts only X25519MLKEM768", async () => {
      const s = await startServer("X25519MLKEM768");
      const serverError = nextTlsClientError(s);
      expect(await tlsHandshake(s, { ecdhCurve: "X25519" })).toBeInstanceOf(
        Error,
      );
      expect(await serverError).toEqual(noSuitableKeyShare);
      expect(groupsOf(s.clientHellos)).toEqual([
        { groups: [X25519], keyShares: [X25519] },
      ]);
    });

    // Makes sure that the server of the X25519 test below refuses a client
    // that offers only the hybrid group, so that a client that tries the
    // hybrid group alone first makes a second connection there.
    it("should refuse a client that offers only X25519MLKEM768 on a server that accepts only X25519", async () => {
      const s = await startServer("X25519");
      expect(
        await tlsHandshake(s, { ecdhCurve: "X25519MLKEM768" }),
      ).toBeInstanceOf(Error);
      expect(groupsOf(s.clientHellos)).toEqual([
        { groups: [X25519MLKEM768], keyShares: [X25519MLKEM768] },
      ]);
    });

    // The ecdhCurve option of a custom agent replaces the default groups, and
    // the client offers all the groups of that option. By the key share rules
    // of the recorder tests, a list with no "*" and no hybrid group gets a
    // key share for its first group only.
    it.each([
      { ecdhCurve: "X25519", groups: [X25519] },
      { ecdhCurve: "X25519:P-256", groups: [X25519, P256] },
    ])(
      "should offer only the groups of the ecdhCurve option of a custom http_agent ($ecdhCurve)",
      async ({ ecdhCurve, groups }) => {
        const s = await startServer("X25519MLKEM768");
        const serverError = nextTlsClientError(s);
        client = createClient({
          url: urlOf(s),
          http_agent: new Https.Agent({ ca: cert, ecdhCurve }),
        });
        expect(await pingAndWait(client)).toEqual({
          success: false,
          error: expect.any(Error),
        });
        expect(await serverError).toEqual(noSuitableKeyShare);
        expect(groupsOf(s.clientHellos)).toEqual([
          { groups, keyShares: [X25519] },
        ]);
      },
    );
  });

  // The client offers the groups of the ecdhCurve option of a custom agent
  // in the order of the option, also a group that the runtime does not offer
  // by default (Node.js: ffdhe8192; Bun: P-521), and also when the
  // application changes the default of the process. The cases with classical
  // groups only run on every runtime whose client honors the option, and the
  // case with the hybrid group where the runtime knows X25519MLKEM768
  // (Node.js with OpenSSL 3.5, Bun 1.4.0 and later), also with a key share
  // that the option asks for with "*" (OpenSSL 3.5). The key shares follow
  // the rules of the recorder tests. A first key share for another group
  // than X25519 gets a HelloRetryRequest for X25519, in the same connection.
  describe.runIf(clientHonorsEcdhCurve)(
    "with the ecdhCurve option of a custom http_agent",
    () => {
      const classicalCase = isBun
        ? {
            runs: true,
            ecdhCurve: "P-384:P-521:X25519",
            groups: [P384, P521, X25519],
            keyShares: [P384],
          }
        : {
            runs: true,
            ecdhCurve: "P-384:ffdhe8192:X25519",
            groups: [P384, ffdhe8192, X25519],
            keyShares: [P384],
          };
      const cases = [
        {
          runs: true,
          ecdhCurve: "X25519",
          groups: [X25519],
          keyShares: [X25519],
        },
        classicalCase,
        {
          runs: isBun || hybridSupport.supported !== false,
          ecdhCurve: "P-256:X25519MLKEM768:X25519",
          groups: [P256, X25519MLKEM768, X25519],
          keyShares: isBun ? [P256, X25519MLKEM768] : [P256],
        },
        {
          runs: !isBun && hybridSupport.supported !== false,
          ecdhCurve: "P-256:*X25519MLKEM768:X25519",
          groups: [P256, X25519MLKEM768, X25519],
          keyShares: [X25519MLKEM768],
        },
      ];
      for (const { runs, ecdhCurve, groups, keyShares } of cases) {
        it.runIf(runs)(
          `should offer the groups of the option in its order when the default changes (${ecdhCurve})`,
          async () => {
            const s = await startServer("X25519");
            const defaultBefore = Tls.DEFAULT_ECDH_CURVE;
            client = createClient({
              url: urlOf(s),
              http_agent: new Https.Agent({ ca: cert, ecdhCurve }),
            });
            // The option of the agent must not become the default of the
            // process, when the client is created or when it connects.
            expect(Tls.DEFAULT_ECDH_CURVE).toBe(defaultBefore);
            Tls.DEFAULT_ECDH_CURVE = "P-256";
            const result = await pingAndWait(client);
            expect(groupsOf(s.clientHellos)).toEqual([{ groups, keyShares }]);
            expect(result).toEqual({ success: true });
            expect(Tls.DEFAULT_ECDH_CURVE).toBe("P-256");
            await client.close();
            expect(Tls.DEFAULT_ECDH_CURVE).toBe("P-256");
          },
        );
      }

      // With a custom http_agent, the tls option has no effect (see the
      // http_agent option of the client): the client must use the agent,
      // also when the tls option is set.
      it("should use the custom http_agent also when the tls option is set", async () => {
        const { ecdhCurve, groups, keyShares } = classicalCase;
        const s = await startServer("X25519");
        client = createClient({
          url: urlOf(s),
          tls: { ca_cert: cert },
          http_agent: new Https.Agent({ ca: cert, ecdhCurve }),
        });
        expect(await pingAndWait(client)).toEqual({ success: true });
        expect(groupsOf(s.clientHellos)).toEqual([{ groups, keyShares }]);
      });
    },
  );

  // A client that offers only the hybrid group first, and then a classical
  // group in a second connection, makes two TLS connections here. A
  // HelloRetryRequest for X25519 is a valid part of one connection. Bun's
  // test server ignores its ecdhCurve option before Bun 1.4.4. There it also
  // accepts the hybrid group alone, so the test does not run.
  it.runIf(serverHonorsEcdhCurve)(
    "should connect to a server that accepts only X25519 in one TLS connection",
    async () => {
      const s = await startServer("X25519");
      expect(await pingAndWait(createTlsClient(s))).toEqual({ success: true });
      expect(s.clientHellos).toEqual([
        expect.objectContaining({
          groups: expect.arrayContaining([X25519]),
        }),
      ]);
    },
  );
});
