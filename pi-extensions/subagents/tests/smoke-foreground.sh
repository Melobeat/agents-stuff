#!/usr/bin/env bash
# End-to-end smoke test. Requires a configured pi model and API credentials.
set -euo pipefail
cd "$(dirname "$0")/.."

# A model stall or a child that never settles must fail the test, not hang CI.
timeout_seconds="${PI_SMOKE_TIMEOUT:-180}"
output_file="$(mktemp "${TMPDIR:-/tmp}/subagents-smoke.XXXXXX")"
trap 'rm -f "$output_file"' EXIT

# Capture to a file rather than a pipe: a long-lived grandchild that inherits
# stdout would keep a command substitution waiting after pi exits.
if ! timeout "${timeout_seconds}" pi -p --no-session \
	"Call the subagent tool exactly once with template 'scout', task 'Reply with exactly: SUBAGENT_SMOKE_OK', context 'This is a smoke test. Do not use tools.' Then report the subagent output." \
	>"$output_file" 2>&1; then
	echo "smoke test failed: pi failed or timed out after ${timeout_seconds}s; output was:" >&2
	cat "$output_file" >&2
	exit 1
fi

if ! grep -q "SUBAGENT_SMOKE_OK" "$output_file"; then
	echo "smoke test failed; output was:" >&2
	cat "$output_file" >&2
	exit 1
fi

echo "foreground smoke test passed"
