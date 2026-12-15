import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as ChildProcess from "node:child_process";
import * as DiagnosticsChannel from "node:diagnostics_channel";
import { once } from "node:events";
import * as Fs from "node:fs";
import Http from "node:http";
import Https from "node:https";
import Net from "node:net";
import * as Os from "node:os";
import * as Path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Tls from "node:tls";
import Vm from "node:vm";
import {
  ClickHouseLogLevel,
  createClient,
  type ClickHouseClient,
  type PingResult,
} from "@clickhouse/client";
import { EnvKeys, getFromEnv } from "@test/utils/env";
import { TestEnv, isOnEnv } from "@test/utils/test_env";

// Checks that the client completes a hybrid post-quantum TLS 1.3 handshake
// with ClickHouse Cloud, with its default TLS settings, and logs the key
// exchange group.
//
// The client does not set the TLS groups: Node.js offers the default groups
// of the OpenSSL that it links. OpenSSL 3.5 is the first release with the
// hybrid post-quantum group X25519MLKEM768. A fixed table (below) gives the
// Node.js releases that offer it by default, and a test compares the table
// with what the runtime offers, so that a Node.js release that changes its
// groups fails the test until the table is updated.
//
// On a runtime with hybrid support, the Cloud test fails unless the
// handshake is hybrid. Cloud rolls out the hybrid group one connection at a
// time: until the rollout reaches an endpoint, a handshake with this endpoint
// is classical and the test fails. On a runtime with no hybrid support, the
// handshake must use a classical group.
//
// Each connection logs one line, with the same keys in each ClickHouse client
// (strict=1: the hybrid check is always on):
//   PQ-TLS protocol=https tls=<version> group=<group> hybrid_support=<yes|no:<reason>>
//     stack=<Node.js and OpenSSL versions> cloud=<provider>/<region> strict=1
// getEphemeralKeyInfo() gives the group. For a hybrid group, Node.js 24.19.0
// and later 24 releases, and 26.5.0 and later, give its name (type TLSGroup).
// The other releases with hybrid support (22.20.0 and later 22 releases, 24
// before 24.19.0, 26 before 26.5.0) give an empty object. All releases name
// the ECDH groups (X25519 and the NIST curves); for an FFDHE group they give
// only the type DH and the size. On a release with hybrid support that gives
// no name, the line shows group=unknown, and the test makes one more
// connection that offers only the hybrid group (a classical service refuses
// it).
// The messages of this test never show a host name, the credentials or the
// text of a server response.

const HybridGroup = "X25519MLKEM768";
// The hybrid ML-KEM groups of OpenSSL 3.5.
const HybridGroups = [HybridGroup, "SecP256r1MLKEM768", "SecP384r1MLKEM1024"];

// The official Node.js builds that offer X25519MLKEM768 by default (the
// "Post-quantum TLS" column of packages/client-node/README.md): for each
// release line (major version), the first release of the line with OpenSSL
// 3.5 or later. The releases before it have OpenSSL 3.0, with no hybrid
// group. A release line that is not in the table has hybrid support when it
// is later than the latest line of the table, and has none when it is
// earlier. A backport to an older line adds the line. Node.js 25, which is
// not maintained, offers the hybrid group too, but the rule gives it "no":
// the test fails there with "update the table".
const HybridSince = new Map<number, string>([
  [22, "22.20.0"],
  [24, "24.5.0"],
  [26, "26.0.0"],
]);

// Gives the major, minor and patch numbers of a version text such as
// "22.20.0" or "3.5.4+quic", or undefined when the text has another form.
function parseVersion(
  text: string | undefined,
): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(text ?? "");
  return match === null
    ? undefined
    : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

// The error for a runtime that the table cannot place. Such a runtime never
// gets "no": a "no" runtime passes also when its hybrid groups are off.
function cannotPlace(what: string): Error {
  return new Error(
    `The table of the Node.js releases with ${HybridGroup} cannot place ` +
      `${what}: update the table of this test`,
  );
}

// The row of the table that applies to this runtime.
interface TableRow {
  // The release line (major version) of Node.js.
  line: number;
  // The entry that gives the hybrid support: the first release of the line
  // with hybrid support, "none" for a line that is not in the table, or
  // "system-OpenSSL-3.5.0" for a build that links the OpenSSL of the system.
  since: string;
  // "yes", or "no:<reason>".
  support: string;
}

// Gives the row of the table for this runtime, with the hybrid support that
// the table gives to it. A Node.js build that links the OpenSSL of the
// system (not an official build) offers the groups of that OpenSSL.
function expectedHybridSupport(): TableRow {
  const versions = process.versions;
  for (const runtime of ["bun", "deno"]) {
    if (versions[runtime] !== undefined) {
      throw cannotPlace(`the runtime ${runtime}`);
    }
  }
  const node = versions["node"];
  const nodeVersion = parseVersion(node);
  if (nodeVersion === undefined) {
    throw cannotPlace(`the Node.js version "${node}"`);
  }
  const line = nodeVersion[0];
  if (process.config.variables.node_shared_openssl) {
    const openssl = versions["openssl"];
    const opensslVersion = parseVersion(openssl);
    if (opensslVersion === undefined) {
      throw cannotPlace(`the version "${openssl}" of the system OpenSSL`);
    }
    const since = "system-OpenSSL-3.5.0";
    return compareVersions(opensslVersion, [3, 5, 0]) >= 0
      ? { line, since, support: "yes" }
      : { line, since, support: `no:system-OpenSSL-${openssl}-before-3.5` };
  }
  const since = HybridSince.get(line);
  if (since !== undefined) {
    // SAFETY: each entry of HybridSince is written as <major>.<minor>.<patch>,
    // the form that parseVersion reads (with another form, compareVersions
    // throws and the tests fail).
    return compareVersions(nodeVersion, parseVersion(since)!) >= 0
      ? { line, since, support: "yes" }
      : { line, since, support: `no:Node.js-${node}-before-${since}` };
  }
  const latestLine = Math.max(...HybridSince.keys());
  return {
    line,
    since: "none",
    support:
      line > latestLine ? "yes" : `no:Node.js-${node}-line-not-in-the-table`,
  };
}

// The names that getEphemeralKeyInfo() gives to the TLS group code points.
const GroupNames = new Map<number, string>([
  [0x0017, "prime256v1"],
  [0x0018, "secp384r1"],
  [0x0019, "secp521r1"],
  [0x001d, "X25519"],
  [0x001e, "X448"],
  [0x0100, "ffdhe2048"],
  [0x0101, "ffdhe3072"],
  [0x0102, "ffdhe4096"],
  [0x0103, "ffdhe6144"],
  [0x0104, "ffdhe8192"],
  [0x11eb, "SecP256r1MLKEM768"],
  [0x11ec, "X25519MLKEM768"],
  [0x11ed, "SecP384r1MLKEM1024"],
]);

function groupName(codePoint: number): string {
  return (
    GroupNames.get(codePoint) ?? `0x${codePoint.toString(16).padStart(4, "0")}`
  );
}

interface ClientHello {
  // The supported_groups extension.
  groups: string[];
  // The groups of the key_share extension.
  keyShares: string[];
}

// Reads the groups of a TLS ClientHello from the first bytes that a client
// sends. The ClientHello can be split over more than one handshake record.
// Gives undefined while the bytes do not have the complete ClientHello.
function parseClientHello(data: Buffer): ClientHello | undefined {
  let message = Buffer.alloc(0);
  let offset = 0;
  while (offset + 5 <= data.length) {
    if (data[offset] !== 22) {
      throw new Error("not a TLS handshake record");
    }
    const end = offset + 5 + data.readUInt16BE(offset + 3);
    if (end > data.length) {
      return undefined;
    }
    message = Buffer.concat([message, data.subarray(offset + 5, end)]);
    offset = end;
    if (message.length >= 4 && message.length >= 4 + message.readUIntBE(1, 3)) {
      break;
    }
  }
  if (message.length < 4 || message.length < 4 + message.readUIntBE(1, 3)) {
    return undefined;
  }
  if (message[0] !== 1) {
    throw new Error("not a ClientHello");
  }
  const hello = message.subarray(4, 4 + message.readUIntBE(1, 3));
  // legacy_version, random, session ID, cipher suites, compression methods
  let p = 2 + 32;
  p += 1 + hello.readUInt8(p);
  p += 2 + hello.readUInt16BE(p);
  p += 1 + hello.readUInt8(p);
  const extensionsEnd = p + 2 + hello.readUInt16BE(p);
  p += 2;
  const result: ClientHello = { groups: [], keyShares: [] };
  while (p + 4 <= extensionsEnd) {
    const type = hello.readUInt16BE(p);
    const body = hello.subarray(p + 4, p + 4 + hello.readUInt16BE(p + 2));
    if (type === 10) {
      for (let q = 2; q + 2 <= body.length; q += 2) {
        result.groups.push(groupName(body.readUInt16BE(q)));
      }
    } else if (type === 51) {
      for (let q = 2; q + 4 <= body.length; q += 4 + body.readUInt16BE(q + 2)) {
        result.keyShares.push(groupName(body.readUInt16BE(q)));
      }
    }
    p += 4 + body.length;
  }
  return result;
}

// Gives the first bytes of tls.connect() with the given options, up to the
// end of its ClientHello, sent to a local listener that never answers.
async function captureClientHello(
  options: Tls.ConnectionOptions,
): Promise<Buffer> {
  const listener = Net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  let socket: Tls.TLSSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const hello = new Promise<Buffer>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("no ClientHello in 5 s")),
        5_000,
      );
      listener.once("connection", (connection: Net.Socket) => {
        let data = Buffer.alloc(0);
        connection.on("error", () => {});
        connection.on("data", (chunk: Buffer) => {
          data = Buffer.concat([data, chunk]);
          try {
            if (parseClientHello(data) !== undefined) {
              clearTimeout(timer);
              resolve(data);
              connection.destroy();
            }
          } catch (error) {
            clearTimeout(timer);
            reject(error);
            connection.destroy();
          }
        });
      });
    });
    socket = Tls.connect({
      host: "127.0.0.1",
      // SAFETY: the listener listens on a TCP address (the "listening"
      // event above), so address() is an AddressInfo.
      port: (listener.address() as Net.AddressInfo).port,
      servername: "localhost",
      ...options,
    });
    socket.on("error", () => {});
    return await hello;
  } finally {
    clearTimeout(timer);
    socket?.destroy();
    listener.close();
  }
}

async function readClientHello(
  options: Tls.ConnectionOptions,
): Promise<ClientHello> {
  const hello = parseClientHello(await captureClientHello(options));
  if (hello === undefined) {
    throw new Error("incomplete ClientHello");
  }
  return hello;
}

// A retry can connect to another endpoint of the service, and hide a
// TLS 1.2 or classical handshake: the checked test does not retry.
const NoRetry = { retry: 0 };

// A connection that the client starts in the background after a checked
// ping ends is counted too: the test counts the connections for this time
// after the ping.
const LateConnectionWindowMs = 500;

// The Cloud job stops after 8 minutes. This test runs after the other Cloud
// tests, which end up to about 3 min 10 s into the job (main, December 2026).
// No wake-up ping starts after 2 minutes, and a ping that started before can
// end up to twice its request timeout (10 s) later: over TLS, the client's
// request timeout fires after twice its value when the request cannot leave
// the socket (issue #1380).
const WakeUpPeriodMs = 120_000;
// The request timeout of the checked pings, when the service is awake. A
// stalled handshake fails a ping after about twice this time (40 s, #1380).
const CheckTimeoutMs = 20_000;
// The request timeout of the client is an idle timeout: a response that comes
// slowly can take longer. An abort signal thus ends each ping at the latest
// at these times: a wake-up ping WakeUpPingLimitMs after the end of the
// wake-up period, a checked ping CheckLimitMs after its start.
const WakeUpPingLimitMs = 20_000;
const CheckLimitMs = 2 * CheckTimeoutMs;
// With group=unknown, the test makes two checked pings, and each waits
// LateConnectionWindowMs more and then reads one local ClientHello (at most
// 5 s). Before the wake-up, the test reads the TLS settings of a new Node.js
// process (at most 10 s). In the worst case, the test thus ends about
// 3 min 10 s + 10 s + 2 min 20 s + 91 s (about 7 minutes) into the job,
// before the job stops. The
// server-free tests of this file take about one second together. A local
// handshake or ClientHello that does not come fails its test after 5 s.

// TLS, certificate and DNS errors do not go away when the service wakes up.
// The certificate errors are the codes that Node.js gives to the OpenSSL
// certificate verification errors.
function isPermanentError(error: unknown): boolean {
  // SAFETY: the code is read with ?. and only compared below: for a value
  // that is not an ErrnoException (no code, or a code that is not a known
  // text), the error is not permanent.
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
  // SAFETY: each field is unknown here, and is read with ?. and checked with
  // typeof (or turned into a string) below.
  const err = error as
    | { code?: unknown; type?: unknown; name?: unknown; message?: unknown }
    | undefined;
  const message = String(err?.message ?? "");
  const parts: string[] = [];
  if (typeof err?.type === "string" && /^[A-Z0-9_]+$/.test(err.type)) {
    // A ClickHouseError: the server's error code and name.
    parts.push(`ClickHouseError ${String(err.code)} ${err.type}`);
  } else if (
    typeof err?.code === "string" &&
    // An OpenSSL error code can have a slash, such as
    // ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE.
    /^[A-Z0-9_/]+$/.test(err.code)
  ) {
    parts.push(err.code);
  } else if (typeof err?.name === "string" && /^\w+$/.test(err.name)) {
    parts.push(err.name);
  } else {
    parts.push("Error");
  }
  // Only the errors that come from OpenSSL (EPROTO, ERR_SSL_*) have an
  // OpenSSL reason. The message of another error can have other text: the
  // body of an HTTP error response, or the names of a certificate (such as
  // ERR_TLS_CERT_ALTNAME_INVALID).
  if (typeof err?.code === "string" && /^(EPROTO|ERR_SSL_)/.test(err.code)) {
    const reason = /:SSL routines:\w+:([a-z0-9 /]+):/i.exec(message);
    if (reason !== null) {
      parts.push(`(${reason[1]})`);
    }
    const alert = /SSL alert number (\d+)/.exec(message);
    if (alert !== null) {
      parts.push(`alert ${alert[1]}`);
    }
  }
  if (ClientMessages.includes(message)) {
    parts.push(message);
  }
  return parts.join(" ");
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
  // SAFETY: getEphemeralKeyInfo() gives null, {}, or an object with some of
  // these fields; its declared type has a required size and a bare object
  // member. The object is read with ?., and the size only for type DH, which
  // always has it.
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

// The TLS version and the group of a socket whose handshake completed.
function handshakeOf(socket: Tls.TLSSocket): Handshake {
  return { protocol: socket.getProtocol(), group: groupOf(socket) };
}

function isHybrid(group: string): boolean {
  return HybridGroups.includes(group);
}

// Function.prototype.toString of a new realm: a patch of
// Function.prototype.toString in this realm cannot change what it gives. A
// function of a new realm has the Function.prototype of that realm, so a
// patch of node:vm that gives back the toString of this realm fails here. A
// patch of node:vm, made when the client module is loaded, that gives back
// a patched toString of a new realm is not seen.
function realmFunctionToString(): Function {
  const toString: unknown = Vm.runInNewContext("Function.prototype.toString");
  if (
    typeof toString !== "function" ||
    Object.getPrototypeOf(toString) === Function.prototype ||
    Object.getPrototypeOf(toString) === Object.getPrototypeOf(Tls.connect)
  ) {
    throw new Error(
      "node:vm did not give Function.prototype.toString of a new realm",
    );
  }
  return toString;
}
const RealmFunctionToString = realmFunctionToString();

// The source text of a function. A patch of a function (a wrapper, a
// Proxy) has another source text.
function sourceOf(f: unknown): string {
  return String(Reflect.apply(RealmFunctionToString, f, []));
}

// The objects whose functions make the TLS connections of a client: the
// modules, the prototypes of their sockets, agents, requests and secure
// contexts (also the native context, whose setECDHCurve() sets the groups),
// and the prototypes of all functions and objects. The script of
// newProcessTlsSettings() has the same names and objects. A name has no "_".
function tlsFunctionHolders(): Record<string, object> {
  const secureContext = Tls.createSecureContext();
  return {
    tls: Tls,
    https: Https,
    http: Http,
    net: Net,
    vm: Vm,
    TLSSocket: Tls.TLSSocket.prototype,
    Socket: Net.Socket.prototype,
    HttpAgent: Http.Agent.prototype,
    HttpsAgent: Https.Agent.prototype,
    ClientRequest: Http.ClientRequest.prototype,
    SecureContext: Object.getPrototypeOf(secureContext),
    NativeSecureContext: Object.getPrototypeOf(secureContext.context),
    // The prototypes of all functions and objects of the realm of the
    // Node.js modules. In a vm pool of Vitest, the test file runs in another
    // realm.
    Function: Object.getPrototypeOf(Tls.connect),
    Object: Object.getPrototypeOf(Tls),
  };
}

// The tls.DEFAULT_* settings, which change the connections of every client.
function tlsDefaults(): Record<string, string> {
  return {
    DEFAULT_ECDH_CURVE: Tls.DEFAULT_ECDH_CURVE,
    DEFAULT_MIN_VERSION: Tls.DEFAULT_MIN_VERSION,
    DEFAULT_MAX_VERSION: Tls.DEFAULT_MAX_VERSION,
    DEFAULT_CIPHERS: Tls.DEFAULT_CIPHERS,
  };
}

// The TLS settings of the process: the tls.DEFAULT_* values, and for each
// object of tlsFunctionHolders() (with the name <holder>):
//   <holder>_<property>  the source text of each own function
//   names_<holder>       its own property names, so that a new property
//                        (also one that is not a function) is a change
//   prototype_<holder>   the holder that is its prototype, "null", or
//                        "(other)", so that a new object in the chain is a
//                        change
// The script of newProcessTlsSettings() makes the same names.
function processTlsSettings(): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...tlsDefaults() };
  const holders = tlsFunctionHolders();
  for (const [holder, object] of Object.entries(holders)) {
    const names = Object.getOwnPropertyNames(object);
    for (const name of names) {
      const value: unknown = Object.getOwnPropertyDescriptor(
        object,
        name,
      )?.value;
      if (typeof value === "function") {
        settings[`${holder}_${name}`] = sourceOf(value);
      }
    }
    settings[`names_${holder}`] = [...names].sort().join(",");
    const prototype: unknown = Object.getPrototypeOf(object);
    settings[`prototype_${holder}`] =
      Object.keys(holders).find((name) => holders[name] === prototype) ??
      (prototype === null ? "null" : "(other)");
  }
  return settings;
}

// processTlsSettings() in a new Node.js process with the options and the
// environment of this process: the values that this process had when it
// started. The code of the modules that this file loads (the client, the
// test setup) runs before this file, so the values that this process has
// when the test starts are no reference.
function newProcessTlsSettings(): Record<string, unknown> {
  const script = `
    const tls = require("node:tls");
    const https = require("node:https");
    const http = require("node:http");
    const net = require("node:net");
    const vm = require("node:vm");
    const toString = vm.runInNewContext("Function.prototype.toString");
    const settings = {
      DEFAULT_ECDH_CURVE: tls.DEFAULT_ECDH_CURVE,
      DEFAULT_MIN_VERSION: tls.DEFAULT_MIN_VERSION,
      DEFAULT_MAX_VERSION: tls.DEFAULT_MAX_VERSION,
      DEFAULT_CIPHERS: tls.DEFAULT_CIPHERS,
    };
    const secureContext = tls.createSecureContext();
    const holders = {
      tls, https, http, net, vm,
      TLSSocket: tls.TLSSocket.prototype,
      Socket: net.Socket.prototype,
      HttpAgent: http.Agent.prototype,
      HttpsAgent: https.Agent.prototype,
      ClientRequest: http.ClientRequest.prototype,
      SecureContext: Object.getPrototypeOf(secureContext),
      NativeSecureContext: Object.getPrototypeOf(secureContext.context),
      Function: Function.prototype,
      Object: Object.prototype,
    };
    for (const [holder, object] of Object.entries(holders)) {
      const names = Object.getOwnPropertyNames(object);
      for (const name of names) {
        const value = Object.getOwnPropertyDescriptor(object, name).value;
        if (typeof value === "function") {
          settings[holder + "_" + name] = toString.call(value);
        }
      }
      settings["names_" + holder] = [...names].sort().join(",");
      const prototype = Object.getPrototypeOf(object);
      settings["prototype_" + holder] =
        Object.keys(holders).find((name) => holders[name] === prototype) ??
        (prototype === null ? "null" : "(other)");
    }
    process.stdout.write(JSON.stringify(settings));`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      ChildProcess.execFileSync(
        process.execPath,
        [...process.execArgv, "-e", script],
        {
          encoding: "utf8",
          timeout: 10_000,
          maxBuffer: 16 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ),
    );
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(
        "Cannot read the TLS settings of a new Node.js process: its output is not JSON",
      );
    }
    // SAFETY: the value is an object (checked here); an error of
    // execFileSync() has the exit status and the signal of the child in
    // these fields, which are only printed.
    const { status, signal } = (
      typeof error === "object" && error !== null ? error : {}
    ) as { status?: unknown; signal?: unknown };
    throw new Error(
      `Cannot read the TLS settings of a new Node.js process: ` +
        `${describeError(error)} (exit status ${String(status)}, signal ${String(signal)})`,
    );
  }
  const settings: Record<string, unknown> =
    typeof parsed === "object" && parsed !== null ? { ...parsed } : {};
  // The script must read each tls.DEFAULT_* setting and each object of
  // tlsFunctionHolders(): a script that skips one would hide its changes.
  const expected = [
    ...Object.keys(tlsDefaults()),
    ...Object.keys(tlsFunctionHolders()).flatMap((holder) => [
      `names_${holder}`,
      `prototype_${holder}`,
    ]),
  ];
  if (
    !expected.every((name) => name in settings) ||
    !Object.values(settings).every((value) => typeof value === "string")
  ) {
    throw new Error(
      "A new Node.js process did not give a text for each TLS setting",
    );
  }
  return settings;
}

// The bytes of a Buffer, another view of an ArrayBuffer, or an ArrayBuffer.
function bytesOf(value: object): Buffer | undefined {
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    );
  }
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
    return Buffer.from(new Uint8Array(value));
  }
  return undefined;
}

// What an object holds, as [key, value] pairs in their order: the entries of
// a Map, the values of a Set, the elements and the length of an array, and
// the own enumerable fields of any other object. The bytes of a view or an
// ArrayBuffer are read by bytesOf(), not here.
function entriesOf(value: object): Array<[unknown, unknown]> {
  if (bytesOf(value) !== undefined) {
    return [];
  }
  if (value instanceof Map) {
    return [...value.entries()];
  }
  if (value instanceof Set) {
    return [...value.values()].map((item) => [undefined, item]);
  }
  const entries: Array<[unknown, unknown]> = Object.entries(value);
  if (Array.isArray(value)) {
    entries.push(["length", value.length]);
  }
  return entries;
}

// A copy of an object for equalsCopy(): the object itself, its prototype,
// and copies of what it holds (bytesOf(), entriesOf()). The internal state of
// other built-in or native objects (a Date, the native context of a
// tls.SecureContext) is not read: such an object is compared by its identity
// and by its fields.
class ObjectCopy {
  readonly entries: Array<[unknown, unknown]> = [];
  readonly object: object;
  readonly prototype: unknown;
  readonly bytes: Buffer | undefined;

  constructor(object: object) {
    this.object = object;
    this.prototype = Object.getPrototypeOf(object);
    this.bytes = bytesOf(object);
  }
}

// A copy of a value that the client can change in place: an object gives an
// ObjectCopy, with a copy of each value that it holds. An object that the
// copy holds already (a reference back to an object that contains it, or a
// second reference to the same object) gives the same ObjectCopy. A
// primitive value and a function are kept as they are.
function copyOf(
  value: unknown,
  copies = new Map<object, ObjectCopy>(),
): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const known = copies.get(value);
  if (known !== undefined) {
    return known;
  }
  const copy = new ObjectCopy(value);
  copies.set(value, copy);
  for (const [key, item] of entriesOf(value)) {
    copy.entries.push([copyOf(key, copies), copyOf(item, copies)]);
  }
  return copy;
}

// Whether a value equals a copy that copyOf() made: an object by its
// identity and by what it holds (its prototype, its bytes, its entries, in
// the same way), any other value with Object.is. The contents of an object
// that the copy holds more than once are compared where it is first met.
function equalsCopy(
  copy: unknown,
  value: unknown,
  compared = new Set<ObjectCopy>(),
): boolean {
  if (!(copy instanceof ObjectCopy)) {
    return Object.is(copy, value);
  }
  if (copy.object !== value) {
    return false;
  }
  if (compared.has(copy)) {
    return true;
  }
  compared.add(copy);
  if (Object.getPrototypeOf(value) !== copy.prototype) {
    return false;
  }
  const bytes = bytesOf(value);
  if (copy.bytes !== undefined || bytes !== undefined) {
    return (
      copy.bytes !== undefined &&
      bytes !== undefined &&
      copy.bytes.equals(bytes)
    );
  }
  const entries = entriesOf(value);
  return (
    entries.length === copy.entries.length &&
    copy.entries.every(([key, item], index) => {
      // SAFETY: index is less than entries.length (checked above).
      const [valueKey, valueItem] = entries[index]!;
      return (
        equalsCopy(key, valueKey, compared) &&
        equalsCopy(item, valueItem, compared)
      );
    })
  );
}

// Copies of the values of settings, for changedSettings().
function copyOfSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(settings).map(([name, value]) => [name, copyOf(value)]),
  );
}

// The names of the settings whose values differ from the copies that
// copyOfSettings() made: an object that the client replaces (also with an
// equal one), and a change in place of an object or of an object that it
// holds, are changes too.
function changedSettings(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names]
    .filter((name) => !equalsCopy(before[name], after[name]))
    .map((name) => (/^\w+$/.test(name) ? name : "(another setting)"));
}

// The options of an agent and the function with which it makes its
// connections.
function agentState(agent: {
  options: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    ...agent.options,
    // SAFETY: an http.Agent has a createConnection method, which the
    // declared type of this parameter does not have; it is only compared.
    createConnection: (agent as { createConnection?: unknown })
      .createConnection,
  };
}

// The test-only agent of the extra connection: it offers only one group. For
// each socket that it makes, it records whether the options that it gives to
// tls.connect() have only that group. A request can add options that the
// agent does not set, such as a secureContext, which has groups of its own.
// A patch of tls.connect() itself is found by the check of the TLS settings
// of the process (processTlsSettings()).
class SingleGroupAgent extends Https.Agent {
  readonly group: string;
  readonly onlyGroupSockets = new WeakSet<object>();

  constructor(group: string) {
    super({ keepAlive: true, minVersion: "TLSv1.3", ecdhCurve: group });
    this.group = group;
  }

  override createConnection(
    ...args: Parameters<Https.Agent["createConnection"]>
  ): ReturnType<Https.Agent["createConnection"]> {
    const socket = super.createConnection(...args);
    // SAFETY: the agent gives createConnection the options of tls.connect();
    // only these two fields are read, and only compared.
    const options = args[0] as { ecdhCurve?: unknown; secureContext?: unknown };
    if (
      socket &&
      options.ecdhCurve === this.group &&
      (options.secureContext === undefined || options.secureContext === null)
    ) {
      this.onlyGroupSockets.add(socket);
    }
    return socket;
  }
}

// The createConnection function of https.Agent when this file is loaded. A
// patch made before (when the client module is loaded) has another source
// text than in a new Node.js process (processTlsSettings()).
const HttpsAgentCreateConnection = Https.Agent.prototype.createConnection;

describe("[Node.js] Hybrid post-quantum TLS support of the runtime", () => {
  it(`should offer ${HybridGroup} by default only where the table says so`, async () => {
    const row = expectedHybridSupport();
    const expected = row.support;
    const offer = await readClientHello({});
    // Each Node.js release offers X25519, the classical group of Cloud, by
    // default. Without it (or with an empty offer, which a reader that reads
    // nothing gives), a release marked "no" would pass.
    expect(
      offer.groups.includes("X25519"),
      "the default offer of tls.connect() has no X25519",
    ).toBe(true);
    const offered = offer.groups.includes(HybridGroup);
    expect(
      offered,
      `Node.js ${process.versions.node} (OpenSSL ${process.versions.openssl}) ` +
        `${offered ? "offers" : "does not offer"} ${HybridGroup} by default, ` +
        `but the table of this test gives hybrid_support=${expected}: ` +
        `update the table (and the README)`,
    ).toBe(expected === "yes");
    // The row of the table that this test checked: the release line and the
    // entry that gave the hybrid support (see TableRow). The check step of
    // the Cloud job requires the entry of the Node.js release line that the
    // job selects: a setup change that installs another release would else
    // check another row.
    console.log(
      `PQ-TLS-TABLE runtime=Node.js line=${row.line} since=${row.since}` +
        ` version=${process.versions.node} openssl=${process.versions.openssl}` +
        ` hybrid_support=${expected} checked`,
    );
  });
});

describe.skipIf(!isOnEnv(TestEnv.Cloud))(
  "[Node.js] TLS key exchange with ClickHouse Cloud",
  () => {
    let host: string;
    let password: string;
    // "yes" or "no:<reason>", from the table.
    let support: string;
    // What tls.connect() offers with the default settings, and its hybrid
    // groups, read before the first connection of a client.
    let defaultOffer: ClientHello;
    let defaultHybridGroups: string[];
    // The TLS settings of the process when it started (from a new Node.js
    // process): the process must still have them before the first
    // connection of a client, and after each ping.
    let initialProcessSettings: Record<string, unknown>;
    let clients: ClickHouseClient[] = [];
    let agent: SingleGroupAgent | undefined;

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

    function createCheckedClient(httpAgent?: Https.Agent): ClickHouseClient {
      const c = createCloudClient(CheckTimeoutMs, httpAgent);
      clients.push(c);
      return c;
    }

    // The service can be idle. Wake it up with a client whose connections
    // the test does not check, so that each checked client pings only once.
    // A ping that fails quickly (for example, a 503 while the service
    // starts) is tried again 1 s later, until the wake-up period ends. A
    // TLS, certificate or DNS error stops the wake-up at once. Each failed
    // ping is printed, so that the log has the reason also when the job
    // stops.
    beforeAll(async () => {
      support = expectedHybridSupport().support;
      initialProcessSettings = copyOfSettings(newProcessTlsSettings());
      const changedAtLoad = changedSettings(
        initialProcessSettings,
        processTlsSettings(),
      );
      if (changedAtLoad.length > 0) {
        throw new Error(
          `The TLS settings of the process differ from those of a new ` +
            `Node.js process (${changedAtLoad.join(", ")}): the client or ` +
            `the test setup changed them when it was loaded`,
        );
      }
      // The test counts the connections of the client through the
      // net.client.socket channel. Some older Node.js releases (such as
      // 22.14.0 and 24.0.0) do not publish a TLS socket there.
      let published = 0;
      const onSocket = () => {
        published++;
      };
      DiagnosticsChannel.subscribe("net.client.socket", onSocket);
      try {
        defaultOffer = await readClientHello({});
      } finally {
        DiagnosticsChannel.unsubscribe("net.client.socket", onSocket);
      }
      if (published !== 1) {
        throw new Error(
          `Node.js ${process.versions.node} published ${published} ` +
            `net.client.socket events for one TLS connection, not 1: the ` +
            `test cannot count the connections of the client`,
        );
      }
      defaultHybridGroups = HybridGroups.filter((group) =>
        defaultOffer.groups.includes(group),
      );
      host = getFromEnv(EnvKeys.host);
      password = getFromEnv(EnvKeys.password);
      const wakeUpClient = createCloudClient(10_000);
      try {
        const deadline = Date.now() + WakeUpPeriodMs;
        let lastReason = "";
        let attempt = 0;
        do {
          const signal = AbortSignal.timeout(
            deadline + WakeUpPingLimitMs - Date.now(),
          );
          const result = await wakeUpClient.ping({
            select: false,
            abort_signal: signal,
          });
          if (result.success) {
            return;
          }
          lastReason = signal.aborted
            ? "the ping did not end before the end of the wake-up time"
            : describeError(result.error);
          attempt++;
          console.warn(`Wake-up ping ${attempt} failed: ${lastReason}`);
          if (isPermanentError(result.error)) {
            break;
          }
          await sleep(1_000);
        } while (Date.now() < deadline);
        throw new Error(`The service did not wake up: ${lastReason}`);
      } finally {
        await wakeUpClient.close();
      }
    });

    afterEach(async () => {
      const closing = clients;
      clients = [];
      try {
        await Promise.all(closing.map((c) => c.close()));
      } finally {
        agent?.destroy();
        agent = undefined;
      }
    });

    function logLine(handshake: Handshake, group: string): void {
      console.log(
        `PQ-TLS protocol=https tls=${handshake.protocol} group=${group}` +
          ` hybrid_support=${support}` +
          ` stack=Node.js ${process.versions.node} OpenSSL ${process.versions.openssl}` +
          ` cloud=${cloudOf(host)} strict=1`,
      );
    }

    // Pings the service once, and reads the TLS state of the client's own
    // socket when its handshake completes. Each completed handshake is
    // logged before a check can fail, so that the log has its group also
    // when the ping fails. The ping must use exactly one new connection: a
    // failed handshake before a good one is also a connection, and so is a
    // connection that the client starts up to LateConnectionWindowMs after
    // the ping ends. A connection counts when the client creates its socket,
    // so a connection with no TLS counts at once. Each test file runs in its
    // own worker, so the channels see only the connections of this test.
    // With a restricted agent, the ping must use a socket that this agent
    // made with only its group, and the agent must have the group list of the
    // test when the request is created. Such a socket offers only one group,
    // so a completed handshake on it used this group: it is logged for
    // group=unknown.
    // The agent of the request must be an https.Agent (or the test's own
    // agent) that makes its connections with the createConnection function
    // of https.Agent as this file found it: a function that the client sets
    // on the agent, a subclass or a patch can change each connection. After
    // the ping and LateConnectionWindowMs, the agent must have the options
    // and the createConnection function that it had when the request was
    // created, the process must have the TLS settings that it had when it
    // started, and tls.connect() must offer what it offered before the first
    // connection of a client: a client
    // that changes a TLS setting after a handshake makes its later
    // connections use it. A change after that time is not seen, and neither
    // is a change of native state behind an option, such as a call of
    // setECDHCurve() on the native context of a secureContext.
    async function pingAndReadHandshake(
      makeClient: () => ClickHouseClient,
      what: string,
      restricted?: { agent: SingleGroupAgent; group: string },
    ): Promise<Handshake> {
      const connections: Array<{
        socket: Net.Socket;
        handshake?: Handshake;
      }> = [];
      const responseSockets: Net.Socket[] = [];
      const agentSettings: Array<{
        agent: { options: Record<string, unknown> };
        before: Record<string, unknown>;
      }> = [];
      // With a restricted agent: each request used this agent, with the
      // group list of the test when the request was created.
      let restrictedOfferKept = restricted !== undefined;
      let ownCreateConnection = false;
      const isRestrictedSocket = (socket: Net.Socket) =>
        restricted !== undefined &&
        Object.values(restricted.agent.sockets).some(
          (sockets) => sockets?.includes(socket) ?? false,
        );
      const restrictedSockets = new Set<Net.Socket>();
      const onSocket = (message: unknown) => {
        // SAFETY: the net.client.socket channel gives { socket } for each
        // socket of a client. A socket with no TLS is a net.Socket: it never
        // emits secureConnect, so the TLS methods below run only on a
        // TLSSocket.
        const socket = (message as { socket: Tls.TLSSocket }).socket;
        const connection: (typeof connections)[number] = { socket };
        connections.push(connection);
        socket.once("secureConnect", () => {
          connection.handshake = handshakeOf(socket);
        });
      };
      // Node.js publishes http.client.request.created after the agent made
      // the socket of the request, but before the request's "socket"
      // listeners (the client has one) run. http.client.request.start comes
      // after them.
      const onRequestCreated = (message: unknown) => {
        // SAFETY: the http.client.request.created channel gives { request }
        // with the ClientRequest that was created.
        const { request } = message as { request: Http.ClientRequest };
        // SAFETY: a ClientRequest keeps the agent that it uses in its agent
        // field, which its declared type does not have. The value and its
        // options are checked before use.
        const requestAgent = (request as { agent?: { options?: unknown } })
          .agent;
        if (
          typeof requestAgent?.options === "object" &&
          requestAgent.options !== null
        ) {
          // SAFETY: the options of an agent are an object (checked above),
          // read only by their own keys.
          const agent = requestAgent as { options: Record<string, unknown> };
          agentSettings.push({
            agent,
            before: copyOfSettings(agentState(agent)),
          });
          const prototype: unknown = Object.getPrototypeOf(agent);
          if (
            Object.prototype.hasOwnProperty.call(agent, "createConnection") ||
            (prototype !== Https.Agent.prototype &&
              prototype !== SingleGroupAgent.prototype) ||
            Https.Agent.prototype.createConnection !==
              HttpsAgentCreateConnection
          ) {
            ownCreateConnection = true;
          }
        }
        if (
          restricted !== undefined &&
          (requestAgent !== restricted.agent ||
            restricted.agent.options.ecdhCurve !== restricted.group)
        ) {
          restrictedOfferKept = false;
        }
      };
      const onRequestStart = (message: unknown) => {
        // SAFETY: the http.client.request.start channel gives { request }
        // with the ClientRequest that starts.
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
      DiagnosticsChannel.subscribe(
        "http.client.request.created",
        onRequestCreated,
      );
      DiagnosticsChannel.subscribe("http.client.request.start", onRequestStart);
      let result: PingResult;
      // Whether the time limit of the test ended the ping: read when the
      // ping ends, before the window after it.
      let aborted: boolean;
      try {
        // The client is created after the subscriptions: a connection that
        // it makes when it is created is counted too.
        const c = makeClient();
        const signal = AbortSignal.timeout(CheckLimitMs);
        result = await c.ping({ select: false, abort_signal: signal });
        aborted = signal.aborted;
        await sleep(LateConnectionWindowMs);
      } finally {
        DiagnosticsChannel.unsubscribe("net.client.socket", onSocket);
        DiagnosticsChannel.unsubscribe(
          "http.client.request.created",
          onRequestCreated,
        );
        DiagnosticsChannel.unsubscribe(
          "http.client.request.start",
          onRequestStart,
        );
      }
      const changedAgentSettings = [
        ...new Set(
          agentSettings.flatMap(({ agent, before }) =>
            changedSettings(before, agentState(agent)),
          ),
        ),
      ];
      const changedProcessSettings = changedSettings(
        initialProcessSettings,
        processTlsSettings(),
      );
      for (const { socket, handshake } of connections) {
        if (handshake !== undefined) {
          logLine(
            handshake,
            handshake.group === "unknown" &&
              restricted !== undefined &&
              restrictedOfferKept &&
              restrictedSockets.has(socket) &&
              restricted.agent.onlyGroupSockets.has(socket)
              ? restricted.group
              : handshake.group,
          );
        }
      }
      if (!result.success) {
        throw new Error(
          `${what} failed: ${
            aborted
              ? `the ping did not end in ${CheckLimitMs / 1000} s`
              : describeError(result.error)
          }`,
        );
      }
      // After the channels are closed: this connection is not counted.
      const offerAfter = await readClientHello({});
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
      if (
        restricted !== undefined &&
        !restricted.agent.onlyGroupSockets.has(connection.socket)
      ) {
        throw new Error(
          `${what}: the connection of the test's agent did not offer only its group`,
        );
      }
      if (restricted !== undefined && !restrictedOfferKept) {
        throw new Error(
          `${what}: the request did not use the test's agent with its group list`,
        );
      }
      if (agentSettings.length !== 1) {
        throw new Error(
          `${what}: expected 1 request with the options of its agent, got ${agentSettings.length}`,
        );
      }
      if (ownCreateConnection) {
        throw new Error(
          `${what}: the agent of the request does not make its connections ` +
            `with the createConnection function of https.Agent (a function ` +
            `of its own, a subclass, or a patch)`,
        );
      }
      if (changedAgentSettings.length > 0) {
        throw new Error(
          `${what}: the options or the createConnection function of the ` +
            `agent changed during the ping ` +
            `(${changedAgentSettings.join(", ")}): later connections use them`,
        );
      }
      if (changedProcessSettings.length > 0) {
        throw new Error(
          `${what}: the TLS settings of the process changed ` +
            `(${changedProcessSettings.join(", ")}): later connections use them`,
        );
      }
      if (
        offerAfter.groups.join(":") !== defaultOffer.groups.join(":") ||
        offerAfter.keyShares.join(":") !== defaultOffer.keyShares.join(":")
      ) {
        throw new Error(
          `${what}: after the ping, tls.connect() offers other groups or key ` +
            `shares than before the first connection`,
        );
      }
      return connection.handshake;
    }

    it(
      "should complete a hybrid TLS 1.3 handshake with the default TLS settings",
      NoRetry,
      async () => {
        const handshake = await pingAndReadHandshake(
          () => createCheckedClient(),
          "Ping",
        );
        expect(handshake.protocol).toEqual("TLSv1.3");
        if (support !== "yes") {
          // The table gives no hybrid support: the group must be classical.
          expect(
            handshake.group !== "unknown" && !isHybrid(handshake.group),
            `hybrid_support=${support}, but the handshake used ` +
              `${handshake.group}: update the table of this test`,
          ).toBe(true);
          return;
        }
        if (handshake.group !== "unknown") {
          expect(
            defaultHybridGroups,
            `the handshake used ${handshake.group}, not a hybrid group of ` +
              `the default offer: the Cloud endpoint is classical, or the ` +
              `client did not offer the hybrid group`,
          ).toContain(handshake.group);
          return;
        }
        // This Node.js release gives no name for a hybrid group (see above).
        // Thus one more connection offers only the hybrid group: a classical
        // service refuses it. A test-only agent; the client never sets the
        // TLS groups itself.
        agent = new SingleGroupAgent(HybridGroup);
        const restrictedAgent = agent;
        const probe = await pingAndReadHandshake(
          () => createCheckedClient(restrictedAgent),
          `Ping with only ${HybridGroup}`,
          { agent, group: HybridGroup },
        );
        expect(probe.protocol).toEqual("TLSv1.3");
        expect([HybridGroup, "unknown"]).toContain(probe.group);
      },
    );
  },
);

describe("[Node.js] ClientHello reader of the TLS key exchange test", () => {
  it("should read the key shares, not the offered groups", async () => {
    expect(await readClientHello({ ecdhCurve: "X25519:prime256v1" })).toEqual({
      groups: ["X25519", "prime256v1"],
      keyShares: ["X25519"],
    });
  });

  // OpenSSL before 3.5 sends one key share, and has no hybrid group.
  it.skipIf(
    compareVersions(parseVersion(process.versions.openssl) ?? [0], [3, 5, 0]) <
      0,
  )("should read two key shares", async () => {
    expect(
      await readClientHello({ ecdhCurve: `*${HybridGroup}:*X25519` }),
    ).toEqual({
      groups: [HybridGroup, "X25519"],
      keyShares: [HybridGroup, "X25519"],
    });
  });

  // Groups that no other test names, and more than two of them: a reader
  // that keeps only some groups or key shares fails.
  it("should read every offered group", async () => {
    expect(
      await readClientHello({ ecdhCurve: "secp521r1:X448:ffdhe2048" }),
    ).toEqual({
      groups: ["secp521r1", "X448", "ffdhe2048"],
      keyShares: ["secp521r1"],
    });
  });

  it.skipIf(
    compareVersions(parseVersion(process.versions.openssl) ?? [0], [3, 5, 0]) <
      0,
  )("should read three key shares", async () => {
    expect(
      await readClientHello({
        ecdhCurve: `*SecP384r1MLKEM1024:*X448:*secp521r1:ffdhe3072`,
      }),
    ).toEqual({
      groups: ["SecP384r1MLKEM1024", "X448", "secp521r1", "ffdhe3072"],
      keyShares: ["SecP384r1MLKEM1024", "X448", "secp521r1"],
    });
  });

  it("should read a ClientHello that is split over two records", async () => {
    const data = await captureClientHello({});
    // The handshake data of each record of the capture: a ClientHello can
    // already come in more than one record.
    const fragments: Buffer[] = [];
    for (let offset = 0; offset + 5 <= data.length;) {
      const end = offset + 5 + data.readUInt16BE(offset + 3);
      fragments.push(data.subarray(offset + 5, end));
      offset = end;
    }
    const fragment = Buffer.concat(fragments);
    const half = Math.floor(fragment.length / 2);
    const record = (part: Buffer) =>
      Buffer.concat([
        data.subarray(0, 3),
        Buffer.from([part.length >> 8, part.length & 0xff]),
        part,
      ]);
    const split = Buffer.concat([
      record(fragment.subarray(0, half)),
      record(fragment.subarray(half)),
    ]);
    expect(parseClientHello(split)).toEqual(parseClientHello(data));
    expect(parseClientHello(split)?.keyShares.length).toBeGreaterThan(0);
    // The first record only, then all but the last byte.
    expect(parseClientHello(split.subarray(0, 5 + half))).toBe(undefined);
    expect(parseClientHello(split.subarray(0, split.length - 1))).toBe(
      undefined,
    );
  });
});

describe("[Node.js] Handshake reader of the TLS key exchange test", () => {
  // A self-signed certificate for localhost and 127.0.0.1 (see
  // packages/client-node/__tests__/unit/node_post_quantum_tls.test.ts).
  const certsPath = "packages/client-node/__tests__/fixtures";
  let cert: Buffer;
  let key: Buffer;

  beforeAll(() => {
    cert = Fs.readFileSync(`${certsPath}/localhost.crt`);
    key = Fs.readFileSync(`${certsPath}/localhost.key`);
  });

  // The group name that getEphemeralKeyInfo() of the socket gives, if any.
  function runtimeGroupName(socket: Tls.TLSSocket): unknown {
    // SAFETY: getEphemeralKeyInfo() gives null or an object; only its name
    // field is read, and only compared.
    return (socket.getEphemeralKeyInfo() as { name?: unknown } | null)?.name;
  }

  // The TLS settings of the client of a local handshake: its own groups and
  // TLS version, and for TLS 1.2 a cipher suite for the certificate of the
  // fixture (an ECDSA key), on both peers. Thus the TLS settings of the
  // process (a minimum TLS version, a cipher list, more key shares) do not
  // change the handshake. With a group list with no "*", OpenSSL sends a key
  // share for the first group only.
  const Tls12Cipher = "ECDHE-ECDSA-AES128-GCM-SHA256";
  function clientOptions(
    groups: string,
    version: Tls.SecureVersion,
  ): Tls.ConnectionOptions {
    return {
      ecdhCurve: groups,
      minVersion: version,
      maxVersion: version,
      ...(version === "TLSv1.2" && { ciphers: Tls12Cipher }),
    };
  }

  // Completes a handshake of tls.connect() with the client options of
  // clientOptions(), with a local server that allows only the given group
  // and TLS version. Gives what handshakeOf() reads on the client, the group
  // name that the runtime gives on the client, and the TLS version of the
  // server's socket, or fails after 5 s.
  async function localHandshake(
    group: string,
    version: Tls.SecureVersion,
    client: Tls.ConnectionOptions,
  ): Promise<{ client: Handshake; name: unknown; server: string | null }> {
    const serverSockets: Net.Socket[] = [];
    const server = Tls.createServer({
      cert,
      key,
      ecdhCurve: group,
      minVersion: version,
      maxVersion: version,
      ...(version === "TLSv1.2" && { ciphers: Tls12Cipher }),
    });
    server.on("connection", (socket: Net.Socket) => {
      serverSockets.push(socket);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    let socket: Tls.TLSSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const serverSide = new Promise<Tls.TLSSocket>((resolve, reject) => {
        server.once("secureConnection", resolve);
        server.on("tlsClientError", reject);
      });
      const clientSocket = Tls.connect({
        host: "127.0.0.1",
        // SAFETY: the server listens on a TCP address (the "listening" event
        // above), so address() is an AddressInfo.
        port: (server.address() as Net.AddressInfo).port,
        servername: "localhost",
        ca: cert,
        ...client,
      });
      socket = clientSocket;
      const clientSide = new Promise<{ handshake: Handshake; name: unknown }>(
        (resolve, reject) => {
          clientSocket.once("secureConnect", () =>
            resolve({
              handshake: handshakeOf(clientSocket),
              name: runtimeGroupName(clientSocket),
            }),
          );
          clientSocket.on("error", reject);
        },
      );
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("no handshake in 5 s")),
          5_000,
        );
      });
      const [{ handshake, name }, serverSocket] = await Promise.race([
        Promise.all([clientSide, serverSide]),
        timeout,
      ]);
      return { client: handshake, name, server: serverSocket.getProtocol() };
    } finally {
      clearTimeout(timer);
      socket?.destroy();
      for (const serverSocket of serverSockets) {
        serverSocket.destroy();
      }
      server.close();
    }
  }

  // Groups of the default offer of every Node.js release. The client offers
  // them with a key share for X25519 only, so a server that allows only
  // prime256v1 or ffdhe2048 answers with a HelloRetryRequest. A reader that
  // reports a fixed group, the first group of the offer, or TLS 1.3 for each
  // handshake fails.
  const ClassicalGroups = "X25519:prime256v1:ffdhe2048";
  it.each([
    { what: "a key share", group: "X25519", keyShare: true },
    { what: "a HelloRetryRequest", group: "prime256v1", keyShare: false },
    { what: "an FFDHE group", group: "ffdhe2048", keyShare: false },
  ])(
    "should read the group of a TLS 1.3 handshake with $what",
    async ({ group, keyShare }) => {
      const options = clientOptions(ClassicalGroups, "TLSv1.3");
      const offer = await readClientHello(options);
      expect(
        offer.groups.includes(group),
        `the offer of the test client has no ${group}`,
      ).toBe(true);
      expect(
        offer.keyShares.includes(group),
        `the offer of the test client has ${keyShare ? "no" : "a"} key share for ${group}`,
      ).toBe(keyShare);
      const { client, server } = await localHandshake(
        group,
        "TLSv1.3",
        options,
      );
      expect({ client, server }).toEqual({
        client: { protocol: "TLSv1.3", group },
        server: "TLSv1.3",
      });
    },
  );

  it("should read the version and the group of a TLS 1.2 handshake", async () => {
    const { client, server } = await localHandshake(
      "X25519",
      "TLSv1.2",
      clientOptions(ClassicalGroups, "TLSv1.2"),
    );
    expect({ client, server }).toEqual({
      client: { protocol: "TLSv1.2", group: "X25519" },
      server: "TLSv1.2",
    });
  });

  // OpenSSL before 3.5 has no hybrid group. Some releases give no name for a
  // hybrid group (see the top of this file): then the reader must give
  // unknown, which makes the Cloud test check the extra connection.
  it.skipIf(
    compareVersions(parseVersion(process.versions.openssl) ?? [0], [3, 5, 0]) <
      0,
  )(
    "should read a hybrid group by the name that the runtime gives, or as unknown",
    async () => {
      const { client, name, server } = await localHandshake(
        HybridGroup,
        "TLSv1.3",
        clientOptions(`${HybridGroup}:X25519`, "TLSv1.3"),
      );
      expect(server).toEqual("TLSv1.3");
      expect([HybridGroup, undefined]).toContain(name);
      expect(client).toEqual({
        protocol: "TLSv1.3",
        group: name ?? "unknown",
      });
    },
  );

  // What getEphemeralKeyInfo() gives on the Node.js releases: null on a
  // server socket or a destroyed socket, {} before a handshake and for a
  // group with no name, the name for an ECDH group or a TLSGroup, and the
  // type DH with the size for an FFDHE group.
  it.each([
    { info: null, group: "unknown" },
    { info: {}, group: "unknown" },
    { info: { type: "ECDH", name: "X448", size: 448 }, group: "X448" },
    {
      info: { type: "TLSGroup", name: "SecP384r1MLKEM1024" },
      group: "SecP384r1MLKEM1024",
    },
    { info: { type: "DH", size: 3072 }, group: "ffdhe3072" },
    { info: { type: "DH", size: 8192 }, group: "ffdhe8192" },
  ])("should read $info as $group", ({ info, group }) => {
    // SAFETY: groupOf() calls only getEphemeralKeyInfo() of the socket.
    const socket = {
      getEphemeralKeyInfo: () => info,
    } as unknown as Tls.TLSSocket;
    expect(groupOf(socket)).toEqual(group);
  });
});

describe("[Node.js] Settings check of the TLS key exchange test", () => {
  type Settings = {
    list: string[];
    buffer: Buffer | string;
    buffers: Buffer[];
    keys: Array<{ pem: Buffer; passphrase: string }>;
    minVersion?: string;
    ecdhCurve?: string;
    checkServerIdentity: unknown;
    secureContext: Tls.SecureContext;
    raw: ArrayBuffer;
    groups: Map<string, string[]>;
    names: Set<string>;
    cycle: { level: number; self?: unknown };
    pair: Array<{ level: number }>;
  };
  const certificate = () => Buffer.from("certificate");
  it.each([
    {
      what: "an array that gets one more element",
      change: (s: Settings) => s.list.push("h2"),
      changed: ["list"],
    },
    {
      what: "a Buffer with a changed byte",
      change: (s: Settings) =>
        Buffer.isBuffer(s.buffer) && s.buffer.fill(0, 0, 1),
      changed: ["buffer"],
    },
    {
      what: "a Buffer in an array with a changed byte",
      change: (s: Settings) => s.buffers[1]?.fill(0, 0, 1),
      changed: ["buffers"],
    },
    {
      what: "a changed field of an object in an array",
      change: (s: Settings) => s.keys.forEach((k) => (k.passphrase = "other")),
      changed: ["keys"],
    },
    {
      what: "a Buffer field of an object in an array with a changed byte",
      change: (s: Settings) => s.keys.forEach((k) => k.pem.fill(0, 0, 1)),
      changed: ["keys"],
    },
    {
      what: "a Buffer replaced with a string",
      change: (s: Settings) => (s.buffer = "certificate"),
      changed: ["buffer"],
    },
    {
      what: "a new setting and a removed one",
      change: (s: Settings) => {
        s.ecdhCurve = "X25519";
        delete s.minVersion;
      },
      changed: ["minVersion", "ecdhCurve"],
    },
    {
      what: "a function replaced with another one",
      change: (s: Settings) => (s.checkServerIdentity = () => undefined),
      changed: ["checkServerIdentity"],
    },
    {
      what: "equal copies in place of the objects",
      change: (s: Settings) => {
        s.list = ["http/1.1"];
        s.buffer = certificate();
        s.buffers = [certificate(), certificate()];
        s.keys = [{ pem: certificate(), passphrase: "secret" }];
      },
      changed: ["list", "buffer", "buffers", "keys"],
    },
    {
      what: "a field of an object of another class changed in place",
      change: (s: Settings) =>
        (s.secureContext.context = Tls.createSecureContext().context),
      changed: ["secureContext"],
    },
    {
      what: "an object with another prototype",
      change: (s: Settings) => Object.setPrototypeOf(s.secureContext, null),
      changed: ["secureContext"],
    },
    {
      what: "an ArrayBuffer with a changed byte",
      change: (s: Settings) => new Uint8Array(s.raw).fill(1, 0, 1),
      changed: ["raw"],
    },
    {
      what: "an array in a Map that gets one more element",
      change: (s: Settings) => s.groups.get("default")?.push("X25519"),
      changed: ["groups"],
    },
    {
      what: "a Set that gets one more value",
      change: (s: Settings) => s.names.add("other"),
      changed: ["names"],
    },
    {
      what: "a changed field of an object that holds a reference to itself",
      change: (s: Settings) => (s.cycle.level = 2),
      changed: ["cycle"],
    },
    {
      what: "a changed field of an object that an array holds twice",
      change: (s: Settings) => {
        const second = s.pair[1];
        if (second !== undefined) {
          second.level = 2;
        }
      },
      changed: ["pair"],
    },
    {
      what: "an equal copy in place of one of the two references",
      change: (s: Settings) => (s.pair[1] = { level: 1 }),
      changed: ["pair"],
    },
    { what: "no change", change: () => {}, changed: [] },
  ])("should name the settings with $what", ({ change, changed }) => {
    const cycle: Settings["cycle"] = { level: 1 };
    cycle.self = cycle;
    const shared = { level: 1 };
    const settings: Settings = {
      list: ["http/1.1"],
      buffer: certificate(),
      buffers: [certificate(), certificate()],
      keys: [{ pem: certificate(), passphrase: "secret" }],
      minVersion: "TLSv1.3",
      checkServerIdentity: Tls.checkServerIdentity,
      secureContext: Tls.createSecureContext(),
      raw: new ArrayBuffer(4),
      groups: new Map([["default", [HybridGroup]]]),
      names: new Set(["default"]),
      cycle,
      pair: [shared, shared],
    };
    const before = copyOfSettings(settings);
    change(settings);
    expect(changedSettings(before, settings)).toEqual(changed);
  });

  it("should find the TLS settings of a new Node.js process in this process", () => {
    // The client and the test setup are loaded: they did not change a TLS
    // setting of the process, or patch one of its functions.
    const atStart = copyOfSettings(newProcessTlsSettings());
    expect(changedSettings(atStart, processTlsSettings())).toEqual([]);
  });

  it("should read the TLS settings of a new Node.js process, not the current ones", () => {
    const atStart = copyOfSettings(newProcessTlsSettings());
    const ecdhCurve = Tls.DEFAULT_ECDH_CURVE;
    const ciphers = Tls.DEFAULT_CIPHERS;
    try {
      // Values that differ from the current ones (a process can start with
      // one of them, for example through --tls-cipher-list).
      Tls.DEFAULT_ECDH_CURVE = ecdhCurve === "X25519" ? "prime256v1" : "X25519";
      Tls.DEFAULT_CIPHERS =
        ciphers === "TLS_AES_128_GCM_SHA256"
          ? "TLS_AES_256_GCM_SHA384"
          : "TLS_AES_128_GCM_SHA256";
      expect(changedSettings(atStart, newProcessTlsSettings())).toEqual([]);
      expect(changedSettings(atStart, processTlsSettings())).toEqual([
        "DEFAULT_ECDH_CURVE",
        "DEFAULT_CIPHERS",
      ]);
    } finally {
      Tls.DEFAULT_ECDH_CURVE = ecdhCurve;
      Tls.DEFAULT_CIPHERS = ciphers;
    }
  });

  it("should find a patch of a TLS function, also when Function.prototype.toString hides it", () => {
    const atStart = copyOfSettings(newProcessTlsSettings());
    const request = Https.request;
    // The Function.prototype of the realm of the Node.js modules (see
    // tlsFunctionHolders()).
    // SAFETY: the prototype of a function is a Function.prototype, which has
    // a toString method.
    const functionPrototype: { toString: (this: unknown) => string } =
      Object.getPrototypeOf(Https.request);
    const toString = functionPrototype.toString;
    const patched = function (this: unknown, ...args: unknown[]) {
      return Reflect.apply(request, this, args);
    };
    try {
      Reflect.set(Https, "request", patched);
      // A toString() that gives the source text of the original function
      // for the patch.
      functionPrototype.toString = function (this: unknown) {
        return Reflect.apply(toString, this === patched ? request : this, []);
      };
      expect(changedSettings(atStart, processTlsSettings())).toEqual([
        "https_request",
        "Function_toString",
      ]);
    } finally {
      functionPrototype.toString = toString;
      Reflect.set(Https, "request", request);
    }
  });

  it("should give the new Node.js process the options and the environment of this process", () => {
    const atStart = newProcessTlsSettings();
    // Values that differ from the ones at the start, set by a module that
    // the new process loads first: through NODE_OPTIONS, and through the
    // options of this process. A module runs after the TLS options of
    // Node.js, so these options do not change the values.
    const ecdhCurve =
      atStart["DEFAULT_ECDH_CURVE"] === "X25519" ? "prime256v1" : "X25519";
    const ciphers =
      atStart["DEFAULT_CIPHERS"] === "TLS_AES_128_GCM_SHA256"
        ? "TLS_AES_256_GCM_SHA384"
        : "TLS_AES_128_GCM_SHA256";
    const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "tls-settings-"));
    const nodeOptions = process.env["NODE_OPTIONS"];
    const execArgv = process.execArgv;
    try {
      const throughEnvironment = Path.join(directory, "environment.cjs");
      Fs.writeFileSync(
        throughEnvironment,
        `require("node:tls").DEFAULT_ECDH_CURVE = ${JSON.stringify(ecdhCurve)};\n`,
      );
      const throughOptions = Path.join(directory, "options.cjs");
      Fs.writeFileSync(
        throughOptions,
        `require("node:tls").DEFAULT_CIPHERS = ${JSON.stringify(ciphers)};\n`,
      );
      process.env["NODE_OPTIONS"] =
        `${nodeOptions ?? ""} --require ${JSON.stringify(throughEnvironment)}`.trim();
      process.execArgv = [...execArgv, "--require", throughOptions];
      const settings = newProcessTlsSettings();
      expect({
        ecdhCurve: settings["DEFAULT_ECDH_CURVE"],
        ciphers: settings["DEFAULT_CIPHERS"],
      }).toEqual({ ecdhCurve, ciphers });
    } finally {
      process.execArgv = execArgv;
      if (nodeOptions === undefined) {
        delete process.env["NODE_OPTIONS"];
      } else {
        process.env["NODE_OPTIONS"] = nodeOptions;
      }
      Fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("[Node.js] Error text of the TLS key exchange test", () => {
  const withCode = (message: string, code: string) =>
    Object.assign(new Error(message), { code });
  it.each([
    {
      what: "an HTTP error whose body looks like an OpenSSL error",
      error: new Error(
        "boom :SSL routines:x:user alice secret: SSL alert number 40",
      ),
      text: "Error",
    },
    {
      what: "a TLS alert",
      error: withCode(
        "C0D0:error:0A000410:SSL routines:ssl3_read_bytes:sslv3 alert handshake failure:../deps/openssl/openssl/ssl/record/rec_layer_s3.c:916:SSL alert number 40",
        "EPROTO",
      ),
      text: "EPROTO (sslv3 alert handshake failure) alert 40",
    },
    {
      what: "a TLS alert of OpenSSL 3.5",
      error: withCode(
        "C08C2F73D57F0000:error:0A000410:SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure:../deps/openssl/openssl/ssl/record/rec_layer_s3.c:918:SSL alert number 40\n",
        "EPROTO",
      ),
      text: "EPROTO (ssl/tls alert handshake failure) alert 40",
    },
    {
      what: "a TLS alert of OpenSSL 3.5 with a code that has a slash",
      error: withCode(
        "C08C2F73D57F0000:error:0A000410:SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure:../deps/openssl/openssl/ssl/record/rec_layer_s3.c:918:SSL alert number 40\n",
        "ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE",
      ),
      text: "ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE (ssl/tls alert handshake failure) alert 40",
    },
    {
      what: "an OpenSSL error with an ERR_SSL_ code",
      error: withCode(
        "C0D0:error:0A00010B:SSL routines:ssl3_get_record:wrong version number:../deps/openssl/openssl/ssl/record/ssl3_record.c:354:",
        "ERR_SSL_WRONG_VERSION_NUMBER",
      ),
      text: "ERR_SSL_WRONG_VERSION_NUMBER (wrong version number)",
    },
    {
      what: "a certificate name error with OpenSSL-like text in a name",
      error: withCode(
        "Hostname/IP does not match certificate's altnames: Host: abc.example.com. is not in the cert's altnames: DNS::SSL routines:x:alice secret:",
        "ERR_TLS_CERT_ALTNAME_INVALID",
      ),
      text: "ERR_TLS_CERT_ALTNAME_INVALID",
    },
    {
      what: "a server error",
      error: Object.assign(
        new Error(
          "default: Authentication failed: password is incorrect, or there is no user with such name.",
        ),
        { code: "516", type: "AUTHENTICATION_FAILED" },
      ),
      text: "ClickHouseError 516 AUTHENTICATION_FAILED",
    },
    {
      what: "a message of the client",
      error: new Error("Timeout error."),
      text: "Error Timeout error.",
    },
    {
      what: "a message of the client with more text",
      error: new Error("Timeout error. abc.example.com"),
      text: "Error",
    },
    {
      what: "an error name with a host name",
      error: Object.assign(new Error("x"), { name: "abc.example.com" }),
      text: "Error",
    },
    {
      what: "a DNS error",
      error: withCode("getaddrinfo ENOTFOUND abc.example.com", "ENOTFOUND"),
      text: "ENOTFOUND",
    },
    {
      what: "a code with a host name",
      error: withCode("abc.example.com", "abc.example.com"),
      text: "Error",
    },
    { what: "a text", error: "abc.example.com", text: "Error" },
    { what: "undefined", error: undefined, text: "Error" },
  ])("should describe $what with $text", ({ error, text }) => {
    expect(describeError(error)).toEqual(text);
  });
});

describe("[Node.js] Cloud location of the TLS key exchange test", () => {
  // The host names of Cloud services, public and private endpoints (see
  // cloudOf()), and other host names. The test titles name no host, so that
  // the output of the Cloud job has no host name.
  it.each([
    {
      what: "an AWS service",
      host: "abc123.us-east-2.aws.clickhouse.cloud",
      location: "aws/us-east-2",
    },
    {
      what: "a GCP service",
      host: "abc123.us-central1.gcp.clickhouse.cloud",
      location: "gcp/us-central1",
    },
    {
      what: "an Azure service",
      host: "abc123.westus3.azure.clickhouse.cloud",
      location: "azure/westus3",
    },
    {
      what: "an AWS private endpoint",
      host: "abc123.eu-west-1.vpce.aws.clickhouse.cloud",
      location: "aws/eu-west-1",
    },
    {
      what: "a GCP private endpoint",
      host: "abc123.europe-west4.p.gcp.clickhouse.cloud",
      location: "gcp/europe-west4",
    },
    {
      what: "an Azure private endpoint",
      host: "abc123.eastus2.privatelink.azure.clickhouse.cloud",
      location: "azure/eastus2",
    },
    {
      what: "an upper-case name with a final dot",
      host: "ABC123.AP-SOUTHEAST-1.AWS.CLICKHOUSE.CLOUD.",
      location: "aws/ap-southeast-1",
    },
    { what: "localhost", host: "localhost", location: "unknown" },
    { what: "an IP address", host: "127.0.0.1", location: "unknown" },
    {
      what: "a name with no service ID",
      host: "us-east-2.aws.clickhouse.cloud",
      location: "unknown",
    },
    {
      what: "a name under another domain",
      host: "abc123.us-east-2.aws.clickhouse.cloud.example.com",
      location: "unknown",
    },
    {
      what: "another domain",
      host: "abc123.us-east-2.aws.example.com",
      location: "unknown",
    },
  ])("should give $location for $what", ({ host, location }) => {
    expect(cloudOf(host)).toEqual(location);
  });
});
