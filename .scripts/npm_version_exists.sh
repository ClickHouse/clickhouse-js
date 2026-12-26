#!/usr/bin/env bash
#
# Prints "true" if <package>@<version> is on the npm registry, and "false" if
# the registry answers E404 (no such version or no such package). Any other
# error (for example, the registry is not available) stops the script with a
# non-zero exit code, so that the caller does not take an outage for "not
# published".
#
# Usage: .scripts/npm_version_exists.sh <package> <version>
set -euo pipefail

pkg=${1:?Usage: $0 <package> <version>}
version=${2:?Usage: $0 <package> <version>}

if out=$(npm view "${pkg}@${version}" version --json 2>/dev/null); then
  echo true
  exit 0
fi

# On an error, `npm view --json` writes {"error": {"code": ...}} to stdout.
code=$(printf '%s' "$out" | node -e '
  try {
    console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).error.code)
  } catch {
    console.log("")
  }
')
if [ "$code" = "E404" ]; then
  echo false
  exit 0
fi

echo "npm view ${pkg}@${version} failed (code: ${code:-unknown}):" >&2
printf '%s\n' "$out" >&2
exit 1
