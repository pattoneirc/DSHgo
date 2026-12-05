# Prints ALL web ports the desktop app listens on (one per line), sorted.
#
# Several processes carry 'desktop-host' in their command line: the desktop app
# itself, a `dsh web` minter spawned by this plugin, or another profile's
# instance. Taking only the first match made the bridge probe a foreign web root,
# answer 401, and conclude "app port null" even though the real workbench was
# listening. Collect every candidate port instead and let the caller pick the
# root that accepts its cookie (scanAppPort in dsh-phone-proxy.cjs does exactly
# that).
$procs = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
  Where-Object { $_.CommandLine -match 'desktop-host' }
if (-not $procs) { return }

$ports = @()
$listening = netstat -ano
foreach ($proc in $procs) {
  foreach ($line in ($listening | Select-String ("LISTENING\s+" + $proc.ProcessId + "$"))) {
    $cols = ($line.ToString().Trim() -split '\s+')
    $ports += [int](($cols[1] -split ':')[-1])
  }
}
$ports | Sort-Object -Unique
