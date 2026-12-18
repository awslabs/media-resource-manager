#!/bin/bash
# check-hosted-template.sh - Check that the template behind the README Launch
# Stack button matches scripts/deploy-pipeline.yaml.
#
# Usage: scripts/check-hosted-template.sh
#
# Reads the templateURL of the Launch Stack buttons in README.md, downloads
# that file with curl and compares its SHA-256 with scripts/deploy-pipeline.yaml
# in this checkout. Needs no AWS credentials and changes nothing.
#
# Prints MATCH or MISMATCH with both SHA-256 values and the hosted file's
# Last-Modified header. Exits 0 on MATCH, 1 on MISMATCH, and 2 when the check
# can't run (the README buttons point to different URLs, or the download
# fails).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
README="$PROJECT_ROOT/README.md"
TEMPLATE="$PROJECT_ROOT/scripts/deploy-pipeline.yaml"

fail() { echo "❌ $*" >&2; exit 2; }

sha256() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1
    fi
}

[ -f "$README" ] || fail "README.md not found at $README"
[ -f "$TEMPLATE" ] || fail "scripts/deploy-pipeline.yaml not found at $TEMPLATE"

# Every Launch Stack button must point at the same template.
URLS=$(grep -o 'templateURL=[^&)]*' "$README" | sed 's/^templateURL=//' | sort -u || true)
[ -n "$URLS" ] || fail "README.md has no Launch Stack button with a templateURL"
if [ "$(printf '%s\n' "$URLS" | wc -l | tr -d ' ')" -ne 1 ]; then
    echo "❌ The Launch Stack buttons in README.md point to different templates:" >&2
    printf '  %s\n' "$URLS" >&2
    exit 2
fi
URL=$URLS

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

curl -fsSL -D "$WORK/headers" -o "$WORK/hosted.yaml" "$URL" \
    || fail "Couldn't download $URL"

LAST_MODIFIED=$(tr -d '\r' < "$WORK/headers" | grep -i '^last-modified:' | tail -n 1 | sed 's/^[^:]*: *//' || true)
HOSTED_SHA=$(sha256 "$WORK/hosted.yaml")
LOCAL_SHA=$(sha256 "$TEMPLATE")

echo "Hosted:   $URL"
echo "          SHA-256 $HOSTED_SHA, Last-Modified ${LAST_MODIFIED:-unknown}"
echo "Local:    scripts/deploy-pipeline.yaml"
echo "          SHA-256 $LOCAL_SHA"

if [ "$HOSTED_SHA" = "$LOCAL_SHA" ]; then
    echo "MATCH"
    exit 0
fi
echo "MISMATCH: upload scripts/deploy-pipeline.yaml to the hosted Launch Stack location and run this check again."
exit 1
