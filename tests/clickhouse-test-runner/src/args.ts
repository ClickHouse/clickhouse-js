import { classifySetting } from "./settings.js";

export interface ParsedArgs {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  secure: boolean;
  query: string | null;
  logComment: string | null;
  sendLogsLevel: string | null;
  maxInsertThreads: string | null;
  multiquery: boolean;
  help: boolean;
  serverSettings: Record<string, string>;
  /** `--param_<name>=<value>`: query parameters, by name. */
  params: Record<string, string>;
  rawArgv: string[];
}

interface OptionSpec {
  long: string;
  short?: string;
  hasArg: boolean;
}

const BASE_OPTIONS: readonly OptionSpec[] = [
  { long: "host", short: "h", hasArg: true },
  { long: "port", hasArg: true },
  { long: "user", short: "u", hasArg: true },
  { long: "password", hasArg: true },
  { long: "database", short: "d", hasArg: true },
  { long: "query", short: "q", hasArg: true },
  { long: "log_comment", hasArg: true },
  { long: "log-comment", hasArg: true },
  { long: "send_logs_level", hasArg: true },
  { long: "send-logs-level", hasArg: true },
  { long: "max_insert_threads", hasArg: true },
  { long: "max-insert-threads", hasArg: true },
  { long: "secure", short: "s", hasArg: false },
  // As in clickhouse-client: `-n` is `--multiquery`, `-m` is `--multiline`.
  { long: "multiline", short: "m", hasArg: false },
  { long: "multiquery", short: "n", hasArg: false },
  { long: "multi-query", hasArg: false },
  { long: "help", hasArg: false },
];

export const KNOWN_LONG_OPTIONS: ReadonlySet<string> = new Set(
  BASE_OPTIONS.map((o) => o.long),
);

const SHORT_TO_LONG: ReadonlyMap<string, string> = new Map(
  BASE_OPTIONS.filter((o) => o.short !== undefined).map((o) => [
    o.short as string,
    o.long,
  ]),
);

const LONG_HAS_ARG: ReadonlyMap<string, boolean> = new Map(
  BASE_OPTIONS.map((o) => [o.long, o.hasArg]),
);

const USAGE_TEXT = [
  "usage: clickhouse-client [options]",
  "",
  "Known server settings are forwarded to ClickHouse.",
  "Client-only and unknown settings are accepted but not sent to server.",
  "If --query is not specified, the query is read from stdin.",
  "",
  "Options:",
  "  -h, --host HOST              Server host (default: localhost)",
  "      --port PORT              Server port (native defaults: 9000 or 9440 with TLS; HTTP default: 8123)",
  "  -u, --user USER              Username (default: default)",
  "      --password PASSWORD      Password (default: empty)",
  "  -d, --database DB            Database (default: default)",
  "  -q, --query SQL              SQL query to execute",
  "      --log_comment VALUE      Comment for query_log records",
  "      --send_logs_level VALUE  Server log level to send with result",
  "      --max_insert_threads VALUE",
  "                               Max insert threads setting",
  "      --param_<name>=<value>   Query parameter for {<name>:<type>}",
  "  -s, --secure                 Use TLS",
  "  -m, --multiline              (ignored, accepted for compatibility)",
  '  -n, --multiquery             (ignored: multiple ";"-separated queries always run)',
  "      --help                   Print this help",
  "",
  "Environment variables:",
  "  CLICKHOUSE_CLIENT_CLI_LOG    Path to log file for troubleshooting",
  "  TEST_RUNNER_BACKEND          passthrough (default), rowbinary, or native",
  "",
].join("\n");

export function printUsage(
  stream: NodeJS.WritableStream = process.stdout,
): void {
  stream.write(USAGE_TEXT);
}

/**
 * `--port` of the real `clickhouse-client` is the native TCP port, and the
 * upstream runner passes it: `clickhouse-test` exports `CLICKHOUSE_PORT_TCP`
 * (9000 by default) for `.sh` tests, and `shell_config.sh` then appends
 * `--port=$CLICKHOUSE_PORT_TCP` to `$CLICKHOUSE_CLIENT`. For the HTTP
 * backends, map that port to the matching HTTP(S) port the runner also
 * exports. Any other port is used as given, as an HTTP port.
 */
export function resolveHttpPort(
  port: number,
  secure: boolean,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const nativePort = Number(
    secure
      ? (env["CLICKHOUSE_PORT_TCP_SECURE"] ?? 9440)
      : (env["CLICKHOUSE_PORT_TCP"] ?? 9000),
  );
  if (port !== nativePort) return port;
  return Number(
    secure
      ? (env["CLICKHOUSE_PORT_HTTPS"] ?? 8443)
      : (env["CLICKHOUSE_PORT_HTTP"] ?? 8123),
  );
}

export function parseArgs(
  argv: string[],
  transport: "http" | "tcp" = "http",
): ParsedArgs {
  const parsed: ParsedArgs = {
    host: "localhost",
    port: 8123,
    user: "default",
    password: "",
    database: "default",
    secure: false,
    query: null,
    logComment: null,
    sendLogsLevel: null,
    maxInsertThreads: null,
    multiquery: false,
    help: false,
    serverSettings: {},
    params: {},
    rawArgv: [...argv],
  };

  // Map of canonical long option -> value (string) or true for flags.
  const seen = new Map<string, string | true>();

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) {
      i++;
      continue;
    }
    if (arg === "--") {
      break;
    }

    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.substring(2, eq) : arg.substring(2);
      const inlineValue = eq >= 0 ? arg.substring(eq + 1) : undefined;

      if (name.length === 0) {
        i++;
        continue;
      }

      if (LONG_HAS_ARG.has(name)) {
        const hasArg = LONG_HAS_ARG.get(name) === true;
        if (!hasArg) {
          seen.set(name, true);
          i++;
          continue;
        }
        let value: string;
        if (inlineValue !== undefined) {
          value = inlineValue;
        } else {
          const next = argv[i + 1];
          if (next === undefined) {
            // Missing required arg: skip silently to mirror lenient behavior.
            i++;
            continue;
          }
          value = next;
          i++;
        }
        seen.set(name, value);
        i++;
        continue;
      }

      // Any other long option is a query parameter (`--param_x=1`), a setting
      // (`--max_threads=1`) or a switch (`--allow_repeated_settings`). As in
      // clickhouse-client, a query parameter always takes the next argument
      // as its value. A setting takes the next argument only when it does not
      // start with `-`, or when it is a negative number (`-1`). Thus a switch
      // does not take the option after it.
      const isParam =
        name.startsWith("param_") && name.length > "param_".length;
      let value: string | undefined = inlineValue;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next !== undefined) {
          const isNegativeNumber =
            /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(next);
          if (isParam || !next.startsWith("-") || isNegativeNumber) {
            value = next;
            i++;
          }
        }
      }
      if (isParam) {
        // As clickhouse-client: a query parameter, not a setting.
        parsed.params[name.slice("param_".length)] = value ?? "";
        i++;
        continue;
      }
      const settingName = name.split("-").join("_");
      if (classifySetting(settingName) === "server") {
        parsed.serverSettings[settingName] = value ?? "1";
      }
      // CLIENT_ONLY / UNKNOWN: silently dropped.
      i++;
      continue;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      // Short option (single-char). We do not bundle.
      const shortName = arg.substring(1);
      const longName = SHORT_TO_LONG.get(shortName);
      if (longName === undefined) {
        i++;
        continue;
      }
      const hasArg = LONG_HAS_ARG.get(longName) === true;
      if (!hasArg) {
        seen.set(longName, true);
        i++;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      seen.set(longName, next);
      i += 2;
      continue;
    }

    // Positional argument: ignored.
    i++;
  }

  const firstNonNull = (...names: string[]): string | null => {
    for (const n of names) {
      const v = seen.get(n);
      if (typeof v === "string") {
        return v;
      }
    }
    return null;
  };

  const hostVal = firstNonNull("host");
  if (hostVal !== null) parsed.host = hostVal;
  parsed.secure = seen.get("secure") === true;
  if (transport === "tcp") parsed.port = parsed.secure ? 9440 : 9000;
  const portVal = firstNonNull("port");
  if (portVal !== null) {
    const n = Number.parseInt(portVal, 10);
    if (!Number.isNaN(n)) parsed.port = n;
  }
  const userVal = firstNonNull("user");
  if (userVal !== null) parsed.user = userVal;
  const passwordVal = firstNonNull("password");
  if (passwordVal !== null) parsed.password = passwordVal;
  const databaseVal = firstNonNull("database");
  if (databaseVal !== null) parsed.database = databaseVal;
  parsed.query = firstNonNull("query");
  parsed.logComment = firstNonNull("log_comment", "log-comment");
  parsed.sendLogsLevel = firstNonNull("send_logs_level", "send-logs-level");
  parsed.maxInsertThreads = firstNonNull(
    "max_insert_threads",
    "max-insert-threads",
  );
  parsed.multiquery =
    seen.get("multiquery") === true || seen.get("multi-query") === true;
  parsed.help = seen.get("help") === true;

  return parsed;
}
