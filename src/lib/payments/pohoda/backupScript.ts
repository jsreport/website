// PowerShell script executed on the VM through azure run command (as SYSTEM) before it is deallocated.
// It lets POHODA create the backup of the accounting units, zips the data folder with the new backups
// and uploads the zip to the blob storage. The VM authenticates to the storage using its managed identity.
// POHODA must be closed by the user before, POHODA killed by the logoff keeps its license occupied and the backup fails,
// so when POHODA is still running, the backup is skipped.
// String.raw keeps the windows path backslashes, the paths are kept ascii only to avoid encoding problems in run command
export const createBackupScript = (containerUrl: string) => String.raw`
$pohoda = 'C:\Program Files (x86)\STORMWARE\POHODA\Pohoda.exe'
$dataDir = 'C:\ProgramData\STORMWARE\POHODA\Data'
$backupDir = $dataDir + '\Z' + [char]0x00E1 + 'lohy'
$azcopyDir = 'C:\azcopy'
$container = '${containerUrl}'

# Pohoda.exe is just a launcher, the program itself runs as StwPh.exe
function Get-PohodaProcesses {
    Get-Process | Where-Object { $_.Path -like 'C:\Program Files (x86)\STORMWARE\*' }
}

if (Get-PohodaProcesses) {
    Write-Output 'BACKUP_SKIPPED POHODA is still running'
    return
}

Write-Output 'Running POHODA backup'
$before = Get-Date
# /N backs up only the accounting units marked with "Nabizet k zalohovani"
Start-Process $pohoda -ArgumentList '/Z', '/N' -ErrorAction Stop
Start-Sleep -Seconds 5
$deadline = (Get-Date).AddMinutes(3)
while ((Get-PohodaProcesses) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 5
}
if (Get-PohodaProcesses) {
    Get-PohodaProcesses | Stop-Process -Force
    throw 'POHODA backup timed out'
}

$newBackups = Get-ChildItem $backupDir -Recurse -File | Where-Object { $_.LastWriteTime -ge $before }
$newBackups | ForEach-Object { Write-Output "Created $($_.Name)" }
if (-not ($newBackups | Where-Object { $_.Name -notlike '*PohodaSYS*' })) {
    # POHODA writes the reason, like database created by another POHODA version, to its batch log
    $log = Get-ChildItem 'C:\ProgramData\STORMWARE\POHODA\Log' -Filter 'Batch*' -File -ErrorAction SilentlyContinue | Select-Object -First 1
    $reason = if ($log) { (Get-Content $log.FullName -Tail 4 | Where-Object { $_.Trim() }) -join ' ' } else { 'no POHODA batch log found' }
    throw "POHODA did not create backup of any accounting unit: $reason"
}

# zip the data folder, but from the backups folder only the backups created now, so the zip doesn't grow with old backups
Write-Output 'Zipping POHODA data'
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$stageDir = "$env:TEMP\pohoda-data"
$zipPath = "$env:TEMP\pohoda-$stamp.zip"
Remove-Item $stageDir, "$env:TEMP\pohoda-*.zip" -Recurse -Force -ErrorAction SilentlyContinue
robocopy $dataDir $stageDir /E /XD $backupDir /R:2 /W:5 /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "Copying POHODA data failed, robocopy exit code $LASTEXITCODE"
}
foreach ($backup in $newBackups) {
    $target = Join-Path $stageDir $backup.FullName.Substring($dataDir.Length + 1)
    New-Item (Split-Path $target) -ItemType Directory -Force | Out-Null
    Copy-Item $backup.FullName $target -ErrorAction Stop
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($stageDir, $zipPath)
Remove-Item $stageDir -Recurse -Force

$azcopy = Get-ChildItem $azcopyDir -Recurse -Filter azcopy.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $azcopy) {
    Write-Output 'Downloading azcopy'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest 'https://aka.ms/downloadazcopy-v10-windows' -OutFile "$env:TEMP\azcopy.zip" -UseBasicParsing -ErrorAction Stop
    Expand-Archive "$env:TEMP\azcopy.zip" $azcopyDir -Force -ErrorAction Stop
    $azcopy = Get-ChildItem $azcopyDir -Recurse -Filter azcopy.exe | Select-Object -First 1
}

Write-Output 'Uploading POHODA data zip'
$env:AZCOPY_AUTO_LOGIN_TYPE = 'MSI'
& $azcopy.FullName copy $zipPath "$container/pohoda-$stamp.zip" --output-level essential
if ($LASTEXITCODE -ne 0) {
    throw "azcopy upload failed with exit code $LASTEXITCODE"
}
Remove-Item $zipPath -Force

Write-Output 'BACKUP_OK'
`
