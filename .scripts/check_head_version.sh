#!/usr/bin/env bash
#
# Before a `latest` publish: checks that <head-version> is a `head` build of
# the commit that is checked out, so that `latest` is built from the same
# commit as the tested `head` build. The checks:
#
#   1. <head-version> is <version>-head.<sha7>.<attempt>, where <version> is
#      the version in <package-dir>/package.json.
#   2. <sha7> is the start of the checked-out commit. If not, `release` moved
#      after the `head` build.
#   3. <package>@<head-version> is on npm.
#
# Usage: .scripts/check_head_version.sh <package> <package-dir> <head-version>
#   for example: .scripts/check_head_version.sh @clickhouse/client \
#     packages/client-node 1.26.0-head.27ed965.1
#
# Run from the repository root.
set -euo pipefail

usage="Usage: $0 <package> <package-dir> <head-version>"
pkg=${1:?$usage}
dir=${2:?$usage}
head_version=${3:?$usage}

fail() {
  echo "::error::$*" >&2
  exit 1
}

version=$(node -p "require('./${dir}/package.json').version")
commit=$(git rev-parse HEAD)
short=${commit::7}

prefix="${version}-head."
if [[ "$head_version" != "$prefix"* ]]; then
  fail "${head_version} is not a head build of ${pkg}@${version} (expected ${prefix}<sha>.<attempt>)."
fi

rest=${head_version#"$prefix"}
if ! [[ "$rest" =~ ^([0-9a-f]{7})\.[0-9]+$ ]]; then
  fail "${head_version} does not have the form ${prefix}<sha>.<attempt>."
fi

head_sha=${BASH_REMATCH[1]}
if [ "$head_sha" != "$short" ]; then
  fail "${head_version} was built from ${head_sha}, but this run builds ${short}. The release branch moved after the head build: test a head build of ${short}, then dispatch with its version."
fi

exists=$(.scripts/npm_version_exists.sh "$pkg" "$head_version")
if [ "$exists" != true ]; then
  fail "${pkg}@${head_version} is not on npm. Dispatch with the version that the head run published."
fi

echo "${pkg}@${head_version} is a head build of ${short}; building ${pkg}@${version} from ${short}."
