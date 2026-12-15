import { describe, it, expect, afterEach, beforeEach } from "vitest";
import ChildProcess from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import Https from "node:https";
import Net from "node:net";
import type { AddressInfo } from "node:net";
import Path from "node:path";
import Tls from "node:tls";
import { createClient, type ClickHouseClient } from "../../src";

// A self-signed certificate for localhost and 127.0.0.1. To make a new one:
// openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
//   -days 36500 -subj "/CN=localhost" \
//   -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
//   -keyout localhost.key -out localhost.crt
const certsPath = "packages/client-node/__tests__/fixtures";
const cert = fs.readFileSync(`${certsPath}/localhost.crt`);
const key = fs.readFileSync(`${certsPath}/localhost.key`);

// TLS group code points (IANA "TLS Supported Groups" registry).
const X25519 = 0x001d;
const P256 = 0x0017;
const P384 = 0x0018;
const P521 = 0x0019;
const ffdhe2048 = 0x0100;
const ffdhe8192 = 0x0104;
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
// groups of the Node.js list, and Node.js offers P-521 by default.
const refusalGroups = isBun
  ? [{ name: "P-521", code: P521 }]
  : [
      { name: "SecP384r1MLKEM1024", code: SecP384r1MLKEM1024 },
      { name: "SecP256r1MLKEM768", code: SecP256r1MLKEM768 },
      { name: "ffdhe8192", code: ffdhe8192 },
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
  let server: TestServer | undefined;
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
    const s = server;
    client = undefined;
    server = undefined;
    try {
      await c?.close();
    } finally {
      if (s !== undefined) {
        await stopServer(s);
      }
    }
  });

  // The HTTPS server accepts only TLS 1.3 and the given group, so that the
  // handshake completes only if the client offers this group. Node.js cannot
  // report the groups of a connection, so the clients connect to a TCP proxy
  // in front of the HTTPS server. The proxy counts the TLS connections and
  // reads the ClientHello of each one. With closeAfterClientHello, the proxy
  // closes each connection after its ClientHello and does not connect to the
  // HTTPS server.
  async function startServer(
    ecdhCurve: string,
    { closeAfterClientHello = false } = {},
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
        res.writeHead(200, { "Content-Type": "text/plain; charset=UTF-8" });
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
    server = s;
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
    client = createClient({ url: urlOf(s), tls: { ca_cert: cert } });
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
  // it.
  async function runtimeDefaultHandshake(
    s: TestServer,
    defaultEcdhCurve?: string,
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
      { stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 },
    );
    // The child can also write harmless warnings to stderr: only its exit
    // code tells whether the handshake failed.
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const [code] = await once(child, "close");
    expect(code, stderr).toBe(0);
  }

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

  // The ways to give the client the TLS settings: the tls option (basic and
  // mutual TLS), and a custom HTTPS agent with no ecdhCurve option. The
  // server does not ask for the client certificate of mutual TLS. `ping` is
  // the result of a ping to a server that accepts the client's groups.
  const clients = [
    {
      connection: "tls option",
      create: createTlsClient,
      ping: { success: true },
    },
    {
      connection: "mutual tls option",
      create: (s: TestServer): ClickHouseClient => {
        client = createClient({
          url: urlOf(s),
          tls: { ca_cert: cert, cert, key },
        });
        return client;
      },
      ping: { success: true },
    },
    {
      connection: "custom http_agent",
      create: (s: TestServer): ClickHouseClient => {
        client = createClient({
          url: urlOf(s),
          http_agent: new Https.Agent({ ca: cert, keepAlive: true }),
        });
        return client;
      },
      ping: { success: true },
    },
  ];
  // With no tls option, the client does not trust the test certificate. So
  // when the handshake gets to the certificate check, the ping fails there.
  const clientsAndUrlOnly = [
    ...clients,
    {
      connection: "https:// URL and no tls option",
      create: (s: TestServer): ClickHouseClient => {
        client = createClient({ url: urlOf(s) });
        return client;
      },
      ping: {
        success: false,
        error: expect.objectContaining({
          code: "DEPTH_ZERO_SELF_SIGNED_CERT",
        }),
      },
    },
  ];

  // The client must offer the default groups of the runtime, not a fixed
  // list, so that it gets the groups that later OpenSSL releases add.
  it.each(clientsAndUrlOnly)(
    "should offer the same groups and key shares as tls.connect() with the default options ($connection)",
    async ({ create, ping }) => {
      const s = await startServer("X25519");
      await runtimeDefaultHandshake(s);
      const result = await create(s).ping();
      // Checked first, so that a failure shows the groups.
      expect(s.clientHellos).toHaveLength(2);
      const [runtimeDefault, fromClient] = s.clientHellos;
      expect(runtimeDefault).not.toBeInstanceOf(Error);
      expect(fromClient).toEqual(runtimeDefault);
      expect(result).toEqual(ping);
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
      async ({ create, ping }) => {
        const s = await startServer("X25519");
        await runtimeDefaultHandshake(s, changedDefault);
        const c = create(s);
        Tls.DEFAULT_ECDH_CURVE = changedDefault;
        const result = await c.ping();
        expect(s.clientHellos).toEqual([
          { groups: [P384, P256, X25519], keyShares: [P384] },
          { groups: [P384, P256, X25519], keyShares: [P384] },
        ]);
        expect(result).toEqual(ping);
      },
    );
  });

  // A client that tries again when the server closes the connection during
  // the handshake can make a second connection with other groups.
  it.each(clientsAndUrlOnly)(
    "should not connect again when the server closes the connection after the ClientHello ($connection)",
    async ({ create }) => {
      const s = await startServer("X25519", { closeAfterClientHello: true });
      expect(await create(s).ping()).toEqual({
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
    server = undefined;
    await stopServer(s);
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
        expect(await create(s).ping()).toEqual({ success: true });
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
        const result = await create(s).ping();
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
        expect(await client.ping()).toEqual({
          success: false,
          error: expect.any(Error),
        });
        expect(await serverError).toEqual(noSuitableKeyShare);
        expect(s.clientHellos).toEqual([{ groups, keyShares: [X25519] }]);
      },
    );
  });

  // A client that offers only the hybrid group first, and then a classical
  // group in a second connection, makes two TLS connections here. A
  // HelloRetryRequest for X25519 is a valid part of one connection.
  it("should connect to a server that accepts only X25519 in one TLS connection", async () => {
    const s = await startServer("X25519");
    expect(await createTlsClient(s).ping()).toEqual({ success: true });
    expect(s.clientHellos).toEqual([
      expect.objectContaining({
        groups: expect.arrayContaining([X25519]),
      }),
    ]);
  });
});
