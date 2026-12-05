# DSHgo phone-remote plugin installer.
# Registers the plugin as a profile bundle dependency *and* selects it in
# dsh.profile.bundles, so it shows up in dsh's plugin manager (已安装插件) with a
# visible entry + toggle and loads as a profile layer. Idempotent: safe to re-run
# after plugin updates.
#
# dsh 0.2.2 only composes the bundles named in dsh.profile.bundles; a dependency
# alone is not selected (verified: `dsh plugin add` on an installed package keeps
# the list unchanged). Older installers stopped at the dependency, so the plugin
# was installed but never loaded.
$ErrorActionPreference = "Stop"
$src      = $PSScriptRoot
$userHome = $env:USERPROFILE
# DSH_HOME wins when set: that is where the running dsh resolves profiles from.
$dshHome  = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $userHome ".dsh" }
$bundles  = Join-Path $dshHome "bundles"
$dest     = Join-Path $bundles "dsh-phone-remote"
$linkTarget = $dest -replace '\\', '/'
$pkgName  = "dsh-phone-remote"

Write-Host "[1/3] Installing plugin files to $dest ..."
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($part in @("package.json", "cordis.patch.yml", "lib", "bridge")) {
  $s = Join-Path $src $part
  $d = Join-Path $dest $part
  if (Test-Path $s -PathType Container) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
    # Copy contents, not the directory itself: updates must not create lib/lib or bridge/bridge.
    Get-ChildItem -LiteralPath $s -Force | Copy-Item -Destination $d -Recurse -Force
  } else {
    Copy-Item $s $d -Force
  }
}

Write-Host "[2/3] Registering plugin in dsh profiles ($dshHome) ..."
$profilesDir = Join-Path $dshHome "profiles"
if (Test-Path $profilesDir) {
  foreach ($prof in Get-ChildItem $profilesDir -Directory) {
    $pkgFile = Join-Path $prof.FullName "package.json"
    $nm      = Join-Path $prof.FullName "node_modules"
    if (-not (Test-Path $pkgFile)) { continue }

    # node_modules link so the package resolves from the profile
    $link = Join-Path $nm $pkgName
    if (-not (Test-Path $link)) {
      New-Item -ItemType Directory -Force -Path $nm | Out-Null
      & cmd /c mklink /J "$link" "$dest" | Out-Null
    }

    # profile manifest: dependency (so the package resolves and the plugin
    # manager lists it) + bundle selection (so the patch layer is applied).
    try {
      $pkg = Get-Content $pkgFile -Raw | ConvertFrom-Json
      $changed = $false

      if (-not $pkg.dependencies) { $pkg | Add-Member -NotePropertyName dependencies -NotePropertyValue (New-Object PSObject) }
      $depName = $pkg.dependencies.PSObject.Properties.Name -contains $pkgName
      $depVal  = if ($depName) { $pkg.dependencies.$pkgName } else { $null }
      $want    = "link:" + $linkTarget
      if (-not $depName -or $depVal -ne $want) {
        if ($depName) { $pkg.dependencies.$pkgName = $want }
        else { $pkg.dependencies | Add-Member -NotePropertyName $pkgName -NotePropertyValue $want }
        $changed = $true
      }

      if (-not $pkg.dsh) { $pkg | Add-Member -NotePropertyName dsh -NotePropertyValue (New-Object PSObject) }
      if (-not $pkg.dsh.profile) { $pkg.dsh | Add-Member -NotePropertyName profile -NotePropertyValue (New-Object PSObject) }
      if (-not $pkg.dsh.profile.bundles) { $pkg.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @() }
      $selected = @($pkg.dsh.profile.bundles)
      if ($selected -notcontains $pkgName) {
        $pkg.dsh.profile.bundles = @($selected + $pkgName)
        $changed = $true
      }

      if ($changed) {
        $json = $pkg | ConvertTo-Json -Depth 32
        # no-BOM UTF-8: dsh's JSON.parse rejects a leading BOM
        [System.IO.File]::WriteAllText($pkgFile, $json, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host ("      " + $prof.Name + ": registered and selected in dsh.profile.bundles")
      } else {
        Write-Host ("      " + $prof.Name + ": already registered")
      }
    } catch {
      Write-Host ("      " + $prof.Name + ": package.json skipped (" + $_.Exception.Message + ")")
    }
  }
}

Write-Host "[3/3] Done."
Write-Host ""
Write-Host "  The plugin now appears in dsh: 插件 → 已安装插件 → 'dsh-phone-remote'."
Write-Host "  Restart dsh, then the phone-remote chain (bridge + login + Tailscale) comes up by itself."
Write-Host "  Phone side: install DSHgo.apk, open once to log in Tailscale."
Write-Host "  Uninstall: remove '$pkgName' from the profile's dsh.profile.bundles and dependencies."
