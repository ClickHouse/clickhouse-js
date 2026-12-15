import * as fs from "node:fs";
import Https from "node:https";
import Tls from "node:tls";
import {
  createClient,
  type ClickHouseClient,
  type ClickHouseClientConfigOptions,
  type PingResult,
} from "../../src";
import { sleep } from "./sleep";

// The clients of the post-quantum TLS test (node_post_quantum_tls.test.ts).
// The test loads this module, and so does the new runtime process of its
// test "with a default that is set before the client is loaded".

// A self-signed certificate for localhost and 127.0.0.1. To make a new one:
// openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
//   -days 36500 -subj "/CN=localhost" \
//   -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
//   -keyout localhost.key -out localhost.crt
export const certsPath = "packages/client-node/__tests__/fixtures";
export const cert = fs.readFileSync(`${certsPath}/localhost.crt`);
export const key = fs.readFileSync(`${certsPath}/localhost.key`);

// The ways to give the client the TLS settings: the tls option (basic and
// mutual TLS), a custom HTTPS agent with no ecdhCurve option, and an https://
// URL with no tls option. The test server does not ask for the client
// certificate of mutual TLS. With no tls option, the client trusts the test
// certificate only where its process does (for example, with
// NODE_EXTRA_CA_CERTS). options are other options of the client, for
// example a short request_timeout.
type Options = Pick<ClickHouseClientConfigOptions, "request_timeout">;
export const connections = {
  "tls option": (url: string, options: Options = {}): ClickHouseClient =>
    createClient({ ...options, url, tls: { ca_cert: cert } }),
  "mutual tls option": (url: string, options: Options = {}): ClickHouseClient =>
    createClient({ ...options, url, tls: { ca_cert: cert, cert, key } }),
  "custom http_agent": (url: string, options: Options = {}): ClickHouseClient =>
    createClient({
      ...options,
      url,
      http_agent: new Https.Agent({ ca: cert, keepAlive: true }),
    }),
  "https:// URL and no tls option": (
    url: string,
    options: Options = {},
  ): ClickHouseClient => createClient({ ...options, url }),
};
export type Connection = keyof typeof connections;

// A client can make another connection after a ping ends, for example a
// request in the background. So the tests wait this long after the pings
// before they count the connections.
const lateConnectionWindowMs = 250;

export async function waitForLateConnections(): Promise<void> {
  await sleep(lateConnectionWindowMs);
}

export async function pingAndWait(c: ClickHouseClient): Promise<PingResult> {
  const result = await c.ping();
  await waitForLateConnections();
  return result;
}

export interface PingReport {
  success: boolean;
  // The code of the error of a failed ping.
  code?: string;
  // tls.DEFAULT_ECDH_CURVE after the ping.
  defaultEcdhCurve: string;
}

function reportOf(result: PingResult): PingReport {
  const code =
    !result.success && "code" in result.error ? result.error.code : undefined;
  return {
    success: result.success,
    ...(typeof code === "string" && { code }),
    defaultEcdhCurve: Tls.DEFAULT_ECDH_CURVE,
  };
}

export interface ClientProcessReport {
  pings: PingReport[];
  // The pings of the clients of otherUrls.
  others: PingReport[];
  // tls.DEFAULT_ECDH_CURVE and tls.DEFAULT_CIPHERS after all clients closed.
  defaultAfterClose: string;
  ciphersAfterClose: string;
}

// Runs in the new runtime process of the test "with a default that is set
// before the client is loaded". That process sets tls.DEFAULT_ECDH_CURVE to a
// first default before it loads this module and the client. Then:
// 1. A first client pings.
// 2. The default changes back to stockDefault, the value before the first
//    default, and the first client pings.
// 3. For each URL of otherUrls, a new client pings, with the stock default.
//    The clients of otherUrls have a request timeout of 1 s, which ends a
//    stalled handshake.
// 4. A second client is created. The default changes to lastDefault, and the
//    first client, the second client and a new third client ping. For each
//    URL of otherUrls, a new client pings again, with the last default.
// 5. The default changes back to stockDefault, loadAgain() loads a new
//    instance of this module and the client, and a client of that instance
//    pings: a client that keeps a fixed copy of the groups when it loads with
//    the stock default offers other groups than the stock default. Then the
//    default changes to lastDefault.
// 6. After a wait of 250 ms, all clients close.
// The process ends only when the timers of the clients have run, so the
// servers get the connections that a client starts later too. A timer that
// does not keep the process alive (unref()) is the exception: for it, only
// the wait of step 6 counts.
export async function pingWhileTheDefaultChanges(
  connection: Connection,
  url: string,
  stockDefault: string,
  lastDefault: string,
  otherUrls: string[],
  loadAgain: () => Promise<{ connections: typeof connections }>,
): Promise<ClientProcessReport> {
  const clients: ClickHouseClient[] = [];
  const create = (
    u: string,
    from = connections,
    options: Options = {},
  ): ClickHouseClient => {
    const c = from[connection](u, options);
    clients.push(c);
    return c;
  };
  const otherOptions = { request_timeout: 1_000 };
  const pings: PingReport[] = [];
  const others: PingReport[] = [];
  try {
    const first = create(url);
    pings.push(reportOf(await first.ping()));
    Tls.DEFAULT_ECDH_CURVE = stockDefault;
    pings.push(reportOf(await first.ping()));
    for (const otherUrl of otherUrls) {
      others.push(
        reportOf(await create(otherUrl, connections, otherOptions).ping()),
      );
    }
    const second = create(url);
    Tls.DEFAULT_ECDH_CURVE = lastDefault;
    pings.push(reportOf(await first.ping()));
    pings.push(reportOf(await second.ping()));
    pings.push(reportOf(await create(url).ping()));
    for (const otherUrl of otherUrls) {
      others.push(
        reportOf(await create(otherUrl, connections, otherOptions).ping()),
      );
    }
    Tls.DEFAULT_ECDH_CURVE = stockDefault;
    const again = await loadAgain();
    pings.push(reportOf(await create(url, again.connections).ping()));
    Tls.DEFAULT_ECDH_CURVE = lastDefault;
    await waitForLateConnections();
  } finally {
    for (const c of clients) {
      await c.close();
    }
  }
  return {
    pings,
    others,
    defaultAfterClose: Tls.DEFAULT_ECDH_CURVE,
    ciphersAfterClose: Tls.DEFAULT_CIPHERS,
  };
}
