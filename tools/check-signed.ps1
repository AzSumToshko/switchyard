# Checks that each file carries an Authenticode signature made with the certificate whose
# thumbprint is given, and that the file is unchanged since it was signed. The release workflow
# runs it on the installer, the app and the daemon after signing them.
#
# The certificate is self-signed, so Windows does not trust its root and reports UnknownError
# rather than Valid. That status is taken only when building the signer's chain finds nothing
# wrong but the untrusted root; anything else (no signature, a file changed after signing,
# another signer, an expired certificate or one not made for code signing) fails.
param(
  [Parameter(Mandatory)][string]$Thumbprint,
  [Parameter(Mandatory)][string[]]$Path
)
$ErrorActionPreference = "Stop"

if ($Thumbprint -notmatch '^[0-9A-Fa-f]{40}$') { throw "The expected thumbprint is not a SHA-1 thumbprint: '$Thumbprint'." }
foreach ($file in $Path) {
  $name = Split-Path $file -Leaf
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "$name is not there." }
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $signer = $signature.SignerCertificate
  if ($signature.Status -eq "NotSigned" -or -not $signer) { throw "$name is not signed." }
  if ($signature.Status -eq "HashMismatch") { throw "$name was changed after it was signed." }
  if ($signer.Thumbprint -ne $Thumbprint.ToUpperInvariant()) { throw "$name is signed by another certificate ($($signer.Subject), $($signer.Thumbprint))." }
  if ($signature.Status -eq "Valid") { Write-Host "$name is signed by $($signer.Subject)."; continue }
  if ($signature.Status -ne "UnknownError") { throw "$name does not verify: $($signature.Status), $($signature.StatusMessage)" }
  $chain = [System.Security.Cryptography.X509Certificates.X509Chain]::new()
  try {
    $chain.ChainPolicy.RevocationMode = "NoCheck"
    # Made for code signing, as Windows requires of an Authenticode signer.
    $null = $chain.ChainPolicy.ApplicationPolicy.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
    $null = $chain.Build($signer)
    $problems = @($chain.ChainStatus | ForEach-Object { $_.Status.ToString() })
  } finally { $chain.Dispose() }
  if ($problems.Count -eq 0 -or @($problems | Where-Object { $_ -ne "UntrustedRoot" }).Count -gt 0) {
    throw "$name does not verify: $($signature.StatusMessage) (certificate chain: $(if ($problems.Count) { $problems -join ', ' } else { 'no problem found' }))"
  }
  Write-Host "$name is signed by $($signer.Subject), whose own root Windows does not trust (self-signed)."
}
