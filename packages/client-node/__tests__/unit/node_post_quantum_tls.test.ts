import { describe, it, expect, afterAll, afterEach, beforeEach } from "vitest";
import ChildProcess from "node:child_process";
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
} from "../utils/post_quantum_tls_clients";

// TLS group code points (IANA "TLS Supported Groups" registry).
const X25519 = 0x001d;
const P256 = 0x0017;
const P384 = 0x0018;
const P521 = 0x0019;
const ffdhe2048 = 0x0100;
const ffdhe8192 = 0x0104;
const brainpoolP384r1tls13 = 0x0020;
const brainpoolP512r1tls13 = 0x0021;
const SecP256r1MLKEM768 = 0x11eb;
const X25519MLKEM768 = 0x11ec;
const SecP384r1MLKEM1024 = 0x11ed;
const hybridGroups = [SecP256r1MLKEM768, X25519MLKEM768, SecP384r1MLKEM1024];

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

// Bun's TLS client ignores the ecdhCurve option and tls.DEFAULT_ECDH_CURVE
// before Bun 1.4.0.
const clientHonorsEcdhCurve =
  bunVersion === undefined ||
  versionAtLeast(bunVersion, bunVersionText, [1, 4, 0]) !== false;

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

// The groups that a TLS ClientHello offers: the supported_groups extension,
// and the groups of the key_share extension, in the order of the client.
interface ClientHello {
  groups: number[];
  keyShares: number[];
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

// Parses a ClientHello handshake message (RFC 8446, sections 4.1.2, 4.2.7
// and 4.2.8).
function parseClientHello(message: Buffer): ClientHello {
  const handshake = readerOf(message);
  if (handshake.readUInt(1) !== 1) {
    throw new Error("The first handshake message is not a ClientHello");
  }
  const hello = readerOf(handshake.readVector(3));
  hello.read(2 + 32); // legacy_version, random
  hello.readVector(1); // legacy_session_id
  hello.readVector(2); // cipher_suites
  hello.readVector(1); // legacy_compression_methods
  const extensions = readerOf(hello.readVector(2));
  const result: ClientHello = { groups: [], keyShares: [] };
  while (!extensions.atEnd()) {
    const type = extensions.readUInt(2);
    const data = readerOf(extensions.readVector(2));
    if (type === 10) {
      // supported_groups
      const groups = readerOf(data.readVector(2));
      while (!groups.atEnd()) {
        result.groups.push(groups.readUInt(2));
      }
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

const runtimeDefaultEcdhCurve = Tls.DEFAULT_ECDH_CURVE;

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
    Tls.DEFAULT_ECDH_CURVE = runtimeDefaultEcdhCurve;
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

  // The HTTPS server accepts only TLS 1.3 and the given group, so that the
  // handshake completes only if the client offers this group. Node.js cannot
  // report the groups of a connection, so the clients connect to a TCP proxy
  // in front of the HTTPS server. The proxy counts the connections, also a
  // connection with no TLS, and reads the ClientHello of each one. When the
  // first bytes of a connection are not a TLS handshake record, the entry of
  // the connection is an error. The tests that ping in this process count
  // the connections 250 ms after the ping ends (pingAndWait()), so that a
  // connection that starts in that time is counted too. With closeAfterClientHello, the proxy closes each
  // connection after its ClientHello and does not connect to the HTTPS
  // server. With closeAfterResponse, the HTTPS server closes the connection
  // after each response, so that each request of a client makes a new
  // connection.
  async function startServer(
    ecdhCurve: string,
    { closeAfterClientHello = false, closeAfterResponse = false } = {},
  ): Promise<TestServer> {
    const https = Https.createServer(
      {
        cert,
        key,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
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
          if (closeAfterClientHello) {
            downstream.end();
          }
        };
        downstream.on("data", readClientHello);
        if (closeAfterClientHello) {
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

  function urlOf(s: TestServer): string {
    return `https://127.0.0.1:${portOf(s.proxy)}`;
  }

  function createTlsClient(s: TestServer): ClickHouseClient {
    client = connections["tls option"](urlOf(s));
    return client;
  }

  // Resolves with the error of the client, or with undefined when the
  // handshake completes.
  function tlsHandshake(
    s: TestServer,
    options: Tls.ConnectionOptions,
  ): Promise<Error | undefined> {
    return new Promise((resolve) => {
      const socket = Tls.connect(
        { host: "127.0.0.1", port: portOf(s.proxy), ca: cert, ...options },
        () => {
          socket.end();
          resolve(undefined);
        },
      );
      socket.on("error", resolve);
      // A handshake that stalls fails after 5 s, so that the test ends.
      socket.setTimeout(5_000, () =>
        socket.destroy(new Error("TLS handshake timed out")),
      );
    });
  }

  // Makes the reference ClientHello: a TLS connection with the default
  // options, from a new Node.js process that does not load the client. So a
  // client that changes the TLS defaults of its process (for example,
  // tls.DEFAULT_ECDH_CURVE) cannot change the reference too. On Node.js, the
  // reference sends TLS records of at most 512 bytes, so that the proxy must
  // join the ClientHello from several records (Bun ignores
  // setMaxSendFragment). The record size does not change the groups. With
  // defaultEcdhCurve, the new process first sets tls.DEFAULT_ECDH_CURVE to
  // it. env is the environment of the new process.
  async function runtimeDefaultHandshake(
    s: TestServer,
    defaultEcdhCurve?: string,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<void> {
    const script = [
      'const tls = require("node:tls");',
      'const fs = require("node:fs");',
      "const [port, caPath, defaultEcdhCurve] = process.argv.slice(1);",
      "if (defaultEcdhCurve !== undefined) {",
      "  tls.DEFAULT_ECDH_CURVE = defaultEcdhCurve;",
      "}",
      "const socket = tls.connect(",
      '  { host: "127.0.0.1", port: Number(port), ca: fs.readFileSync(caPath) },',
      "  () => socket.end(),",
      ");",
      "socket.setMaxSendFragment(512);",
      'socket.on("error", (err) => {',
      "  console.error(err);",
      "  process.exitCode = 1;",
      "});",
      "socket.setTimeout(5000, () =>",
      '  socket.destroy(new Error("TLS handshake timed out")),',
      ");",
    ].join("\n");
    const child = ChildProcess.spawn(
      process.execPath,
      [
        "-e",
        script,
        String(portOf(s.proxy)),
        Path.resolve(certsPath, "localhost.crt"),
        ...(defaultEcdhCurve === undefined ? [] : [defaultEcdhCurve]),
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
  // runtime process, with the environment env. The process reads the stock
  // value of tls.DEFAULT_ECDH_CURVE, and sets it to firstDefault before it
  // loads the client. It loads the TypeScript sources with the Vite servers
  // that Vitest makes (createViteServer of vitest/node), a new server for each
  // load. It writes its report on a line that starts with the marker.
  async function clientProcess(
    s: TestServer,
    connection: Connection,
    firstDefault: string,
    lastDefault: string,
    failureServers: TestServer[],
    env: NodeJS.ProcessEnv,
  ): Promise<ClientProcessReport & { stockDefault: string }> {
    const marker = "CLIENT-PROCESS-REPORT ";
    const script = [
      'const tls = require("node:tls");',
      "const [clientModule, connection, url, firstDefault, lastDefault, failureUrls] =",
      "  process.argv.slice(1);",
      "const stockDefault = tls.DEFAULT_ECDH_CURVE;",
      "tls.DEFAULT_ECDH_CURVE = firstDefault;",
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
      "      JSON.parse(failureUrls),",
      "      load,",
      "    ),",
      "  )",
      "  .finally(() => Promise.all(servers.map((server) => server.close())))",
      "  .then((report) =>",
      `    console.log(${JSON.stringify(marker)} + JSON.stringify({ stockDefault, ...report })),`,
      "  )",
      "  .catch((err) => {",
      "    console.error(err);",
      "    process.exitCode = 1;",
      "  });",
    ].join("\n");
    const child = ChildProcess.spawn(
      process.execPath,
      [
        "-e",
        script,
        Path.resolve(
          "packages/client-node/__tests__/utils/post_quantum_tls_clients.ts",
        ),
        connection,
        urlOf(s),
        firstDefault,
        lastDefault,
        JSON.stringify(failureServers.map(urlOf)),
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
  // the OPENSSL_CONF environment variable when it starts, and uses these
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

  // The cached results of stockDefaultEcdhCurve() and trustStoreError(). A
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

  // The value of tls.DEFAULT_ECDH_CURVE in a new runtime process that does
  // not load the client.
  const stockDefaultEcdhCurve = cached(async () => {
    const child = ChildProcess.spawn(
      process.execPath,
      ["-e", 'process.stdout.write(require("node:tls").DEFAULT_ECDH_CURVE)'],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const [code] = await once(child, "close");
    expect(code, stderr).toBe(0);
    return stdout;
  });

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
  // have a group that no other test names (ffdhe2048).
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
        ecdhCurve: "*X25519:*P-256:*P-384:ffdhe2048",
        groups: [X25519, P256, P384, ffdhe2048],
        keyShares: [X25519, P256, P384],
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
          expect(s.clientHellos).toEqual([
            { groups: [X25519], keyShares: [X25519] },
            { groups, keyShares },
          ]);
        },
      );
    }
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
    create: (s: TestServer): ClickHouseClient => {
      client = connections[connection](urlOf(s));
      return client;
    },
    pingError,
  });
  const clients = [
    entry("tls option"),
    entry("mutual tls option"),
    entry("custom http_agent"),
  ];
  const clientsAndUrlOnly = [
    ...clients,
    entry("https:// URL and no tls option", trustStoreError),
  ];
  const expectedPing = (code: string | undefined) =>
    code === undefined
      ? { success: true }
      : { success: false, error: expect.objectContaining({ code }) };

  // The client must offer the default groups of the runtime, not a fixed
  // list, so that it gets the groups that later OpenSSL releases add. It
  // must also leave the default of the process (tls.DEFAULT_ECDH_CURVE) as
  // it is: a client that replaces it with an equal list offers the same
  // groups, but changes the TLS settings of all other code of the process.
  it.each(clientsAndUrlOnly)(
    "should offer the same groups and key shares as tls.connect() with the default options ($connection)",
    async ({ create, pingError }) => {
      const code = await pingError();
      const s = await startServer("X25519");
      await runtimeDefaultHandshake(s);
      const c = create(s);
      const result = await pingAndWait(c);
      // Checked first, so that a failure shows the groups.
      expect(s.clientHellos).toHaveLength(2);
      const [runtimeDefault, fromClient] = s.clientHellos;
      expect(runtimeDefault).not.toBeInstanceOf(Error);
      expect(fromClient).toEqual(runtimeDefault);
      expect(result).toEqual(expectedPing(code));
      await c.close();
      expect(Tls.DEFAULT_ECDH_CURVE).toBe(await stockDefaultEcdhCurve());
    },
  );

  // A client with a fixed copy of today's default groups offers the same
  // groups as the runtime until the default changes. So this test changes
  // the default (tls.DEFAULT_ECDH_CURVE) in the test process, after it
  // creates the client, and in the reference process. Node.js reads the
  // default at each new connection. By the key share rules of the recorder
  // tests, the reference then sends a key share for the first group only.
  describe.runIf(clientHonorsEcdhCurve)("with a changed default", () => {
    const changedDefault = "P-384:P-256:X25519";
    it.each(clientsAndUrlOnly)(
      "should offer the same groups and key shares as tls.connect() ($connection)",
      async ({ create, pingError }) => {
        const code = await pingError();
        const s = await startServer("X25519");
        await runtimeDefaultHandshake(s, changedDefault);
        const c = create(s);
        Tls.DEFAULT_ECDH_CURVE = changedDefault;
        const result = await pingAndWait(c);
        expect(s.clientHellos).toEqual([
          { groups: [P384, P256, X25519], keyShares: [P384] },
          { groups: [P384, P256, X25519], keyShares: [P384] },
        ]);
        expect(result).toEqual(expectedPing(code));
      },
    );
  });

  // A client must also keep a default that the application sets before it
  // loads or first uses the client: a client that resets the default, or
  // reads it once and keeps it, passes the test above. In this test process,
  // the Vitest setup file loads the client, and the tests above use it, before
  // a test changes the default. So this test runs the client in a new runtime
  // process that sets the default before it loads the client. There, the
  // clients ping while the default changes (see pingWhileTheDefaultChanges()),
  // to a server that closes the connection after each response, so that each
  // ping makes a new connection. Each ClientHello must have the groups of the
  // default at the time of its ping, and the default must stay as the process
  // set it, also after the clients close. On Node.js, the process has an
  // OpenSSL config that changes the stock default groups, so that a client
  // with a fixed copy of today's groups for the stock default fails. The
  // references come from tls.connect() in new processes with the same
  // environment. With the stock default, and again with the last default,
  // the process also pings a server that closes the connection after the
  // ClientHello and, where the hybrid tests run, a server that refuses the
  // client's groups. The process ends only when the timers of the clients
  // have run, so that the count of these servers also has a connection that
  // a client starts later. For a timer that does not keep the process alive
  // (unref()), the process waits 250 ms after its last ping.
  describe.runIf(clientHonorsEcdhCurve)(
    "with a default that is set before the client is loaded",
    () => {
      const firstDefault = "P-384:P-256:X25519";
      const lastDefault = "P-256:X25519:P-384";
      it.each(clientsAndUrlOnly)(
        "should offer the default groups at the time of each ping and keep the default ($connection)",
        async ({ connection, pingError }) => {
          const code = await pingError();
          const stockDefault = await stockDefaultEcdhCurve();
          const failureServers = [
            await startServer("X25519", { closeAfterClientHello: true }),
          ];
          if (runHybridTests) {
            const group = await groupNotOfferedByDefault();
            failureServers.push(await startServer(group.name));
          }
          const s = await startServer("X25519", { closeAfterResponse: true });
          const env = {
            ...process.env,
            OPENSSL_CONF: opensslConfigWithGroups("X25519:P-521:P-256"),
          };
          await runtimeDefaultHandshake(s, firstDefault, env);
          await runtimeDefaultHandshake(s, undefined, env);
          await runtimeDefaultHandshake(s, lastDefault, env);
          const report = await clientProcess(
            s,
            connection,
            firstDefault,
            lastDefault,
            failureServers,
            env,
          );
          expect(s.clientHellos).toHaveLength(9);
          const [first, stock, last, ...fromClient] = s.clientHellos;
          expect(first).toEqual({
            groups: [P384, P256, X25519],
            keyShares: [P384],
          });
          expect(last).toEqual({
            groups: [P256, X25519, P384],
            keyShares: [P256],
          });
          expect(stock).toEqual(
            isBun
              ? expect.objectContaining({ groups: expect.any(Array) })
              : { groups: [X25519, P521, P256], keyShares: [X25519] },
          );
          expect(fromClient).toEqual([first, stock, last, last, last, stock]);
          for (const failureServer of failureServers) {
            expect(failureServer.clientHellos).toEqual([stock, last]);
          }
          const ping =
            code === undefined ? { success: true } : { success: false, code };
          expect(report).toEqual({
            stockDefault,
            pings: [
              { ...ping, defaultEcdhCurve: firstDefault },
              { ...ping, defaultEcdhCurve: stockDefault },
              { ...ping, defaultEcdhCurve: lastDefault },
              { ...ping, defaultEcdhCurve: lastDefault },
              { ...ping, defaultEcdhCurve: lastDefault },
              { ...ping, defaultEcdhCurve: stockDefault },
            ],
            failures: [stockDefault, lastDefault].flatMap((defaultEcdhCurve) =>
              failureServers.map(() =>
                expect.objectContaining({ success: false, defaultEcdhCurve }),
              ),
            ),
            defaultAfterClose: lastDefault,
          });
        },
      );
    },
  );

  // A client that tries again when the server closes the connection during
  // the handshake can make a second connection with other groups.
  it.each(clientsAndUrlOnly)(
    "should not connect again when the server closes the connection after the ClientHello ($connection)",
    async ({ create }) => {
      const s = await startServer("X25519", { closeAfterClientHello: true });
      expect(await pingAndWait(create(s))).toEqual({
        success: false,
        error: expect.any(Error),
      });
      expect(s.clientHellos).toHaveLength(1);
      expect(s.clientHellos[0]).not.toBeInstanceOf(Error);
    },
  );

  // A group that the test server can use alone and that the runtime does
  // not offer by default, from the reference ClientHello: a TLS
  // configuration of the system can add groups to the defaults.
  async function groupNotOfferedByDefault(): Promise<{
    name: string;
    code: number;
  }> {
    const s = await startServer("X25519");
    await runtimeDefaultHandshake(s);
    const reference = onlyClientHello(s);
    await stopTemporaryServer(s);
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
    it.each(clients)(
      "should connect to a server that accepts only X25519MLKEM768 in one TLS connection with a X25519MLKEM768 key share ($connection)",
      async ({ create }) => {
        const s = await startServer("X25519MLKEM768");
        expect(await pingAndWait(create(s))).toEqual({ success: true });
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
    it.each(clientsAndUrlOnly)(
      "should not try other groups when the server refuses the default groups ($connection)",
      async ({ create }) => {
        const group = await groupNotOfferedByDefault();
        const s = await startServer(group.name);
        const result = await pingAndWait(create(s));
        // Checked first: a client that offers this group connects, and then
        // the test fails here, not at the ping result.
        expect(s.clientHellos).toEqual([
          expect.objectContaining({
            groups: expect.not.arrayContaining([group.code]),
            keyShares: expect.arrayContaining([X25519MLKEM768]),
          }),
        ]);
        expect(result).toEqual({ success: false, error: expect.any(Error) });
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
      expect(s.clientHellos).toEqual([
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
      expect(s.clientHellos).toEqual([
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
        expect(s.clientHellos).toEqual([{ groups, keyShares: [X25519] }]);
      },
    );
  });

  // The client offers the groups of the ecdhCurve option of a custom agent
  // in the order of the option, also a group that the runtime does not offer
  // by default (Node.js: ffdhe8192; Bun: P-521), and also when the
  // application changes the default of the process. The cases with classical
  // groups only run on every runtime whose client honors the option, and the
  // case with the hybrid group where the runtime knows X25519MLKEM768
  // (Node.js with OpenSSL 3.5, Bun 1.4.0 and later). The key shares follow
  // the rules of the recorder tests. A first key share for P-256 or P-384
  // gets a HelloRetryRequest for X25519, in the same connection.
  describe.runIf(clientHonorsEcdhCurve)(
    "with the ecdhCurve option of a custom http_agent",
    () => {
      const cases = [
        {
          runs: true,
          ecdhCurve: "X25519",
          groups: [X25519],
          keyShares: [X25519],
        },
        isBun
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
            },
        {
          runs: isBun || hybridSupport.supported !== false,
          ecdhCurve: "P-256:X25519MLKEM768:X25519",
          groups: [P256, X25519MLKEM768, X25519],
          keyShares: isBun ? [P256, X25519MLKEM768] : [P256],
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
            expect(s.clientHellos).toEqual([{ groups, keyShares }]);
            expect(result).toEqual({ success: true });
            expect(Tls.DEFAULT_ECDH_CURVE).toBe("P-256");
            await client.close();
            expect(Tls.DEFAULT_ECDH_CURVE).toBe("P-256");
          },
        );
      }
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
