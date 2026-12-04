#!/bin/sh
# Runs the unit tests for js/links.js on macOS JavaScriptCore (no Node.js needed).
# Usage: ./tests/run.sh   (works from any folder; it moves to the repo root first)
# Exit status 0 = all tests passed, 1 = a test failed.

set -u

cd "$(dirname "$0")/.." || exit 2

# On a Mac, run them the way they were written. Anywhere else (a Linux box, a cloud
# session), run the same tests under Node.js through tests/node-shim.js.
if command -v osascript >/dev/null 2>&1; then
  osascript -l JavaScript tests/links.test.js
  exit $?
fi

if command -v node >/dev/null 2>&1; then
  node tests/node-shim.js
  exit $?
fi

echo "Neither osascript (Mac) nor node was found, so the tests cannot run here." >&2
exit 2
