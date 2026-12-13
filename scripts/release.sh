#!/usr/bin/env bash
# Deterministic release: the same steps, in the same order, with the same gates, every time,
# from a laptop or from CI. Any failed step stops the release; a failed check after promotion
# rolls production back automatically.
#
#   npm run release                 # full pipeline
#   SKIP_VERIFY=1 npm run release   # CI already ran the gates in an earlier job
#
# Optional:
#   VERCEL_TOKEN                     non-interactive auth (CI)
#   VERCEL_AUTOMATION_BYPASS_SECRET  probe the candidate *before* promotion (protected preview URLs)
#   PRODUCTION_URL                   defaults to the project's production alias below
set -euo pipefail

PRODUCTION_URL="${PRODUCTION_URL:-https://ajaia-docs-gamma-umber.vercel.app}"
VERCEL="${VERCEL_BIN:-npx --yes vercel@50}"
# One wrapper so every Vercel call is authenticated the same way. (Avoids "${array[@]}" on an
# empty array, which `set -u` treats as unbound in the bash 3.2 that macOS ships.)
vc() {
  if [[ -n "${VERCEL_TOKEN:-}" ]]; then $VERCEL "$@" --token "$VERCEL_TOKEN"; else $VERCEL "$@"; fi
}
RELEASE_LOG="${RELEASE_LOG:-releases.log}"
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
git_sha="$(git rev-parse --short HEAD 2>/dev/null || echo 'no-git')"

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31mRELEASE FAILED: %s\033[0m\n' "$*" >&2; record "failed" "$*"; exit 1; }
record() {
  printf '{"startedAt":"%s","finishedAt":"%s","git":"%s","outcome":"%s","detail":"%s","previous":"%s","candidate":"%s"}\n' \
    "$started_at" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$git_sha" "$1" "${2:-}" "${previous:-}" "${candidate:-}" >> "$RELEASE_LOG"
}

step "1/7 Preflight"
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 20 || (major === 20 && minor < 19)) { console.error("Node >= 20.19 required, found " + process.versions.node); process.exit(1); }'
[[ -f .vercel/project.json ]] || fail "project is not linked (run: vercel link)"
vc whoami >/dev/null 2>&1 || fail "Vercel CLI is not authenticated (run: vercel login, or set VERCEL_TOKEN)"
curl -fsS "$PRODUCTION_URL/api/health" >/dev/null || echo "warning: production health check failed before release"

if [[ -z "${SKIP_VERIFY:-}" ]]; then
  step "2/7 Pre-release gate: tests, latency budgets, production build"
  npm run verify || fail "pre-release gate"
else
  step "2/7 Pre-release gate skipped (SKIP_VERIFY set; CI ran it)"
fi

step "3/7 Record the current production deployment (rollback target)"
# Capture first, then parse: piping straight into an early-exiting awk sends SIGPIPE to the CLI,
# which `pipefail` turns into a silent abort.
inspect_output="$(vc inspect "$PRODUCTION_URL" 2>&1)" || fail "could not inspect $PRODUCTION_URL"
previous="$(printf '%s\n' "$inspect_output" | awk '$1 == "id" && !found { print $2; found = 1 }')"
[[ -n "$previous" ]] || fail "could not determine the current production deployment"
echo "previous production deployment: $previous"

step "4/7 Build and deploy the candidate without moving the production domain"
candidate="$(vc deploy --prod --skip-domain --yes 2>/dev/null | tail -n 1)"
[[ "$candidate" == https://* ]] || fail "deploy did not return a deployment URL"
echo "candidate: $candidate"

if [[ -n "${VERCEL_AUTOMATION_BYPASS_SECRET:-}" ]]; then
  step "5/7 Probe the candidate before it receives traffic"
  PROBE_BYPASS_SECRET="$VERCEL_AUTOMATION_BYPASS_SECRET" PROBE_SAVES=10 node scripts/probe.js "$candidate" \
    || fail "candidate probe failed; production was not touched"
else
  step "5/7 Candidate probe skipped (no VERCEL_AUTOMATION_BYPASS_SECRET; preview URLs are protected)"
fi

step "6/7 Promote the candidate to production"
vc promote "$candidate" --yes || fail "promotion failed; production unchanged"

step "7/7 Post-release probe against production (auto-rollback on failure)"
probe_ok=""
for attempt in 1 2 3; do
  if node scripts/probe.js "$PRODUCTION_URL"; then probe_ok=1; break; fi
  echo "probe attempt $attempt failed; retrying in 10s"
  sleep 10
done
if [[ -z "$probe_ok" ]]; then
  step "Rolling back to $previous"
  vc rollback "$previous" --yes || true
  node scripts/probe.js "$PRODUCTION_URL" >/dev/null 2>&1 && echo "rollback verified: production is healthy on $previous"
  fail "post-release probe failed; rolled back to $previous"
fi

record "released"
printf '\n\033[1;32mRELEASED %s (git %s). Previous: %s\033[0m\n' "$candidate" "$git_sha" "$previous"
