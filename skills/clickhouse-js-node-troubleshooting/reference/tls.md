# TLS / Certificate Errors

> **Requires:** `>= 0.0.8` (basic and mutual TLS support added in 0.0.8). For custom HTTP agent with TLS, see `>= 1.2.0` (`http_agent` option); note that when using a custom agent, the `tls` config option is ignored.

The `tls` option needs an `https://` URL. With `http://`, the client ignores it and connects in plain text. It sends the credentials and the data unencrypted, and it does not send a client certificate. The client gives no error or warning about the ignored option.

## Basic TLS (CA certificate only)

```js
import fs from "fs";
import { createClient } from "@clickhouse/client";

const client = createClient({
  url: "https://<hostname>:<port>",
  username: "<user>",
  password: "<pass>",
  tls: {
    ca_cert: fs.readFileSync("certs/CA.pem"),
  },
});
```

## Mutual TLS (client certificate + key)

```js
import fs from "fs";
import { createClient } from "@clickhouse/client";

const client = createClient({
  url: "https://<hostname>:<port>",
  username: "<user>",
  tls: {
    ca_cert: fs.readFileSync("certs/CA.pem"),
    cert: fs.readFileSync("certs/client.crt"),
    key: fs.readFileSync("certs/client.key"),
  },
});
```

Set `username` to a ClickHouse user that accepts the common name (`CN`) of the certificate. For the client certificate, use an ECDSA key on the P-384 curve, or an RSA key of 3072 bits or more. These are classical keys: the key type does not make the client authentication post-quantum.

> **Tip (`>= 1.2.0`):** If you need a custom HTTP(S) agent, use the `http_agent` option. Only set `set_basic_auth_header: false` if you must avoid sending the basic-auth `Authorization` header (for example, due to a header conflict); in that case, provide alternative auth headers such as `X-ClickHouse-User` / `X-ClickHouse-Key` via `http_headers`.

## Post-quantum TLS

The client does not choose the TLS key exchange: the OpenSSL library of the Node.js runtime decides which key exchanges the client offers, and the server selects one. With OpenSSL 3.5 or later, Node.js offers the hybrid post-quantum key exchange `X25519MLKEM768` first, with no client configuration. The official Node.js builds have OpenSSL 3.5 or later from 22.20.0, from 24.5.0, and in all 26.x releases. Node.js 22.0–22.19 and 24.0–24.4 have OpenSSL 3.0, which offers only classical key exchanges. Check the runtime with `node -p process.versions.openssl`. The server must also support `X25519MLKEM768` (ClickHouse 25.11 and later, 25.8.23 and later in 25.8).

## Common TLS errors

### `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`

**Scenario A — Private/internal CA (most common for self-hosted):** The server's certificate was issued by a private CA that Node.js doesn't trust. Pass the CA certificate explicitly:

```js
tls: {
  ca_cert: fs.readFileSync('certs/CA.pem'),
}
```

**Scenario B — ClickHouse Cloud:** The CA is a well-known public CA; this error typically means the system CA bundle is outdated or the URL/hostname is wrong. Updating Node.js or the system certificates usually resolves it.

### `self signed certificate` / `self signed certificate in certificate chain`

The server uses a self-signed cert (the certificate is its own CA). Options in order of preference:

1. Pass the self-signed cert as the CA:

   ```js
   tls: {
     ca_cert: fs.readFileSync("certs/server.crt");
   }
   ```

2. Only for a local test server — disable verification via a custom agent (`>= 1.2.0`):

   ```js
   import https from "https";
   import { createClient } from "@clickhouse/client";

   const client = createClient({
     url: "https://<hostname>:<port>",
     username: "<user>",
     password: "<pass>",
     http_agent: new https.Agent({ rejectUnauthorized: false }),
     // Optional: only disable the basic-auth Authorization header if you need to
     // provide alternative auth headers instead.
     set_basic_auth_header: false,
     http_headers: {
       "X-ClickHouse-User": "<user>",
       "X-ClickHouse-Key": "<pass>",
     },
   });
   ```

   > ⚠️ Use `rejectUnauthorized: false` only for a local test server. It disables all certificate verification: the client then accepts any server, also the server of an attacker. Never use it for a remote server or in production.

### `wrong version number` (`EPROTO`, `ERR_SSL_WRONG_VERSION_NUMBER`) / `ECONNREFUSED` on HTTPS URL

`wrong version number` means that the URL is `https://`, but the port is a plain HTTP port. `ECONNREFUSED` means that no server listens on the port. Check the port in the URL: by default, ClickHouse uses 8443 for HTTPS and 8123 for HTTP. Use the HTTPS port of the server, or enable HTTPS on the server. Do not change the URL to `http://` to remove the error: with `http://`, the client sends the password and the data unencrypted.

### `alert handshake failure` (`EPROTO`, SSL alert number 40)

One cause: the server requires the post-quantum key exchange `X25519MLKEM768`, and the OpenSSL library of the Node.js runtime is older than 3.5. Check it with `node -p process.versions.openssl`, and use a Node.js release with OpenSSL 3.5 or later (see [Post-quantum TLS](#post-quantum-tls)).

Another cause: the `ecdhCurve` option of a custom `http_agent` has no group that the server supports, for example `X25519MLKEM768:X25519` and a server that supports only `P-256`. The option replaces the default list of groups. Include `X25519MLKEM768` to keep the post-quantum key exchange. To also connect to a server without it, include the classical groups that the server supports, for example `ecdhCurve: "X25519MLKEM768:X25519:P-256:P-384"`.

Of the hybrid groups, Node.js offers only `X25519MLKEM768` by default. A server can require another hybrid group, for example `SecP384r1MLKEM1024`. For such a server, set `ecdhCurve` of a custom `http_agent` to a list with that group and the default groups that you need, for example `SecP384r1MLKEM1024:X25519MLKEM768:X25519:P-256:P-384`.

### `Failed to set ECDH curve` (`ERR_CRYPTO_OPERATION_FAILED`)

The `ecdhCurve` list of a custom `http_agent` has a group that the OpenSSL library of the Node.js runtime does not know, and each request fails. For example, OpenSSL before 3.5 does not know `X25519MLKEM768`. Check the runtime with `node -p process.versions.openssl`, and use a Node.js release with OpenSSL 3.5 or later (see [Post-quantum TLS](#post-quantum-tls)).
