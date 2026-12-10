# Siapkan acslite (di WSL) untuk modem di LAN. Jalankan di PowerShell "Run as administrator".
#   .\uji-modem.ps1            -> nyalakan service, buka firewall port 7547, hapus portproxy lama
#   .\uji-modem.ps1 -Stop      -> matikan service dan tutup firewall
# Modem diteruskan lewat panel\cwmp-gate.js (dijalankan di jendela PowerShell biasa).
param(
    [switch]$Stop,
    [string]$LanIP = '192.168.80.228',
    [string]$ModemSubnet = '10.20.20.0/24',
    [string]$Distro = 'kali-linux'
)
$ErrorActionPreference = 'Stop'
$rule = 'ACSLite uji modem'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Write-Host 'Jalankan PowerShell sebagai Administrator.' -ForegroundColor Red; exit 1 }

# Portproxy lama meneruskan SEMUA lalu lintas (termasuk /web dan /api): selalu dihapus
netsh interface portproxy delete v4tov4 listenaddress=$LanIP listenport=7547 | Out-Null
Remove-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue

if ($Stop) {
    wsl.exe -d $Distro -u root --exec systemctl stop acslite
    wsl.exe -d $Distro --exec pkill -f 'sleep infinity'
    Write-Host 'acslite dimatikan dan firewall ditutup. Hentikan juga cwmp-gate dengan Ctrl+C.'
    exit 0
}

# Folder socket MariaDB kadang hilang setelah WSL boot ulang
wsl.exe -d $Distro -u root --exec install -d -o mysql -g mysql -m 755 /run/mariadbd
wsl.exe -d $Distro -u root --exec systemctl restart mariadb
wsl.exe -d $Distro -u root --exec systemctl restart acslite

# Jaga WSL tetap hidup selama pengujian
Start-Process wsl.exe -ArgumentList "-d $Distro --exec sleep infinity" -WindowStyle Hidden

New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort 7547 -LocalAddress $LanIP -RemoteAddress $ModemSubnet -Action Allow -Profile Any | Out-Null

Start-Sleep -Seconds 8
Write-Host ''
Write-Host "Status service : $(wsl.exe -d $Distro --exec systemctl is-active acslite)"
Write-Host "ACS URL modem  : http://${LanIP}:7547/"
Write-Host ''
Write-Host 'Lanjutkan di jendela PowerShell BIASA (biarkan terbuka):'
Write-Host "  node `"$PSScriptRoot\panel\cwmp-gate.js`" $LanIP"
Write-Host "  node `"$PSScriptRoot\panel\server.js`""
