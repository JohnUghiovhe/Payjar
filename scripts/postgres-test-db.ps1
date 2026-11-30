param(
  [ValidateSet('up', 'down', 'status', 'reset')]
  [string]$Action = 'up'
)

$ErrorActionPreference = 'Stop'

$ContainerName = 'payjar-postgres'
$Port = 55432
$Image = 'docker.io/library/postgres:16-alpine'
$Databases = @('payjar', 'payjar_test')

$Runtime = if (Get-Command podman -ErrorAction SilentlyContinue) {
  'podman'
} elseif (Get-Command docker -ErrorAction SilentlyContinue) {
  'docker'
} else {
  throw 'Neither podman nor docker is available on PATH.'
}

function Test-ContainerExists {
  $name = & $Runtime ps -a --filter "name=^/${ContainerName}$" --format '{{.Names}}'
  return ($name -eq $ContainerName)
}

function Test-ContainerRunning {
  $name = & $Runtime ps --filter "name=^/${ContainerName}$" --format '{{.Names}}'
  return ($name -eq $ContainerName)
}

function Wait-UntilReady {
  for ($attempt = 0; $attempt -lt 60; $attempt++) {
    & $Runtime exec $ContainerName pg_isready -U postgres -d postgres 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
      return
    }
    Start-Sleep -Seconds 1
  }

  throw 'PostgreSQL did not become ready within 60 seconds.'
}

function Ensure-Databases {
  foreach ($database in $Databases) {
    $exists = & $Runtime exec $ContainerName psql -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$database'"

    if ($LASTEXITCODE -ne 0) {
      throw "Could not inspect databases in $ContainerName."
    }

    if ("$exists".Trim() -ne '1') {
      & $Runtime exec $ContainerName psql -U postgres -d postgres -c "CREATE DATABASE $database" | Out-Null

      if ($LASTEXITCODE -ne 0) {
        throw "Could not create database $database."
      }

      Write-Host "Created database $database."
    }
  }
}

switch ($Action) {
  'up' {
    if (Test-ContainerExists) {
      if (-not (Test-ContainerRunning)) {
        & $Runtime start $ContainerName | Out-Null
      }
    } else {
      & $Runtime run -d `
        --name $ContainerName `
        -e POSTGRES_USER=postgres `
        -e POSTGRES_PASSWORD=postgres `
        -e POSTGRES_DB=payjar `
        -p "${Port}:5432" `
        $Image | Out-Null
    }

    Wait-UntilReady
    Ensure-Databases
    Write-Host ''
    Write-Host "PostgreSQL is ready on 127.0.0.1:$Port"
    Write-Host '  App database: payjar'
    Write-Host '  Test database: payjar_test'
    Write-Host ''
    Write-Host 'Run: npm run test:integration'
  }

  'down' {
    if (Test-ContainerExists) {
      & $Runtime rm -f $ContainerName | Out-Null
      Write-Host "Removed container $ContainerName."
    } else {
      Write-Host "Container $ContainerName does not exist."
    }
  }

  'reset' {
    if (Test-ContainerExists) {
      & $Runtime rm -f $ContainerName | Out-Null
    }
    & $PSCommandPath -Action up
  }

  'status' {
    if (Test-ContainerRunning) {
      & $Runtime ps --filter "name=^/${ContainerName}$"
      & $Runtime exec $ContainerName psql -U postgres -d postgres -c '\l'
    } elseif (Test-ContainerExists) {
      Write-Host "Container $ContainerName exists but is stopped."
    } else {
      Write-Host "Container $ContainerName does not exist. Run: ./scripts/postgres-test-db.ps1 up"
    }
  }
}
