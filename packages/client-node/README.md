# @clickhouse/client

Official Node.js client for [ClickHouse](https://clickhouse.com/), written
purely in TypeScript and thoroughly tested against actual ClickHouse versions.

It is built on top of the Node.js [HTTP](https://nodejs.org/api/http.html) and
[Stream](https://nodejs.org/api/stream.html) APIs and supports streaming for
both selects and inserts. The client has zero external dependencies and is
optimized for maximum performance.

> Looking for a browser / edge runtime (Cloudflare Workers, etc.) instead? Use
> [`@clickhouse/client-web`](https://www.npmjs.com/package/@clickhouse/client-web).

## Installation

```sh
npm i @clickhouse/client
```

## Environment requirements

Node.js must be available in the environment to run the client. The client is
compatible with all the [maintained](https://github.com/nodejs/release#readme)
Node.js releases.

| Node.js version | Supported? | Post-quantum TLS |
| --------------- | ---------- | ---------------- |
| 26.x            | ✔          | All releases     |
| 24.x            | ✔          | 24.5.0 or later  |
| 22.x            | ✔          | 22.20.0 or later |

The Post-quantum TLS column gives the official Node.js builds that offer the
hybrid post-quantum key exchange `X25519MLKEM768` by default. The OpenSSL library
of the Node.js runtime, not the client, decides which key exchanges the client
offers, and only OpenSSL 3.5 or later offers this one. To see the OpenSSL
version, run `node -p process.versions.openssl`.

If using TypeScript, version
[4.5](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-4-5.html)
or above is required to enable
[inline import and export syntax](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-4-5.html#type-modifiers-on-import-names).

## Compatibility with ClickHouse

Each client release supports the ClickHouse versions that get security updates
on its release date. The
[ClickHouse security policy](https://github.com/ClickHouse/ClickHouse/blob/master/SECURITY.md#security-change-log-and-support)
gives these versions. The CI of the client repository tests the versions that
get security updates now, and also the `head` and `latest` builds of ClickHouse.
A row of the table keeps the versions of its release date, also when the CI no
longer tests one of them.

| Client version  | ClickHouse                     |
| --------------- | ------------------------------ |
| 1.26.x          | 26.3, 26.8, 26.9, 26.10, 26.11 |
| 1.12.0 – 1.25.x | 24.8+                          |

Other ClickHouse versions may work too; however, this is best-effort support
and is not guaranteed. For a ClickHouse version that is newer than your client
release, use the latest client release.

## Quick start

```ts
import { createClient } from "@clickhouse/client";

const client = createClient({
  url: process.env.CLICKHOUSE_URL ?? "http://localhost:8123",
  username: process.env.CLICKHOUSE_USER ?? "default",
  password: process.env.CLICKHOUSE_PASSWORD ?? "",
});

const resultSet = await client.query({
  query: "SELECT * FROM system.tables",
  format: "JSONEachRow",
});

const tables = await resultSet.json();
console.log(tables);

await client.close();
```

See more examples in the
[examples directory](https://github.com/ClickHouse/clickhouse-js/tree/main/examples).

## Documentation

See the [ClickHouse website](https://clickhouse.com/docs/integrations/javascript)
for the full documentation.

## Changelog

See [`CHANGELOG.md`](https://github.com/ClickHouse/clickhouse-js/blob/main/packages/client-node/CHANGELOG.md).

## Contact us

If you have any questions or need help, feel free to reach out to us in the
[Community Slack](https://clickhouse.com/slack) (`#clickhouse-js` channel) or
via [GitHub issues](https://github.com/ClickHouse/clickhouse-js/issues).

## License

[Apache 2.0](https://github.com/ClickHouse/clickhouse-js/blob/main/LICENSE)
