# PowerShell compatibility wrapper for the cross-platform test database manager.
#
# Previously this script started a container named `payjar-postgres` bound to
# all interfaces (`55432:5432`) containing both `payjar` and `payjar_test`, and
# `down`/`reset` could delete that mixed container. It now delegates to
# `scripts/postgres-test-db.mjs`, which uses `compose.test.yml` (or direct
# Docker/Podman commands) for a loopback-only, disposable `payjar_test` container
# named `payjar-postgres-test` and never touches development databases.
#
# Prefer the cross-platform npm scripts on Windows and Linux:
#   npm run test:db:up       # start and wait until ready
#   npm run test:db:status   # container health, loopback binding, DB readiness
#   npm run test:db:ready    # non-destructive DB readiness gate
#   npm run test:db:reset    # recreate empty public schema in payjar_test only
#   npm run test:db:stop     # stop test container (keep volume)
#   npm run test:db:down     # remove disposable test container and test volume
param(
  [ValidateSet('up', 'recreate', 'down', 'status', 'ready', 'reset', 'stop')]
  [string]$Action = 'up'
)

$ErrorActionPreference = 'Stop'

$NodeScript = Join-Path $PSScriptRoot 'postgres-test-db.mjs'
& node $NodeScript $Action

if ($LASTEXITCODE -ne 0) {
  throw "Test database action '$Action' failed with exit code $LASTEXITCODE."
}
