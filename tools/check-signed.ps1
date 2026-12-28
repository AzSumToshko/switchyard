# Checks that each file carries an Authenticode signature made with the certificate whose
# thumbprint is given, and that the file is unchanged since it was signed. The release workflow
# runs it on the installer, the app and the daemon after signing them.
#
# The certificate is self-signed, so Windows does not trust its root and reports UnknownError
# rather than Valid. That is taken only when Windows' own verdict (WinVerifyTrust, asked directly
# below) is exactly "the root is not trusted" (CERT_E_UNTRUSTEDROOT), and building the signer's
# chain finds nothing wrong but that root. UnknownError also covers other failures, such as a
# broken timestamp countersignature, and those fail, as does anything else (no signature, a file
# changed after signing, another signer, an expired certificate or one not made for code signing).
param(
  [Parameter(Mandatory)][string]$Thumbprint,
  [Parameter(Mandatory)][string[]]$Path
)
$ErrorActionPreference = "Stop"

# WinVerifyTrust with the Authenticode policy, as Get-AuthenticodeSignature calls it, but returning
# the HRESULT itself. No revocation check and no interface: only the file and its chain are judged.
if (-not ("SwitchyardTrust" -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SwitchyardTrust {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct FileInfo {
    public uint cbStruct;
    public string pcwszFilePath;
    public IntPtr hFile;
    public IntPtr pgKnownSubject;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct TrustData {
    public uint cbStruct;
    public IntPtr pPolicyCallbackData;
    public IntPtr pSIPClientData;
    public uint dwUIChoice;
    public uint fdwRevocationChecks;
    public uint dwUnionChoice;
    public IntPtr pFile;
    public uint dwStateAction;
    public IntPtr hWVTStateData;
    public IntPtr pwszURLReference;
    public uint dwProvFlags;
    public uint dwUIContext;
    public IntPtr pSignatureSettings;
  }
  [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
  static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref TrustData data);
  static readonly Guid GenericVerifyV2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
  public static int Verify(string path) {
    var file = new FileInfo { cbStruct = (uint)Marshal.SizeOf(typeof(FileInfo)), pcwszFilePath = path };
    IntPtr pFile = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(FileInfo)));
    try {
      Marshal.StructureToPtr(file, pFile, false);
      var data = new TrustData {
        cbStruct = (uint)Marshal.SizeOf(typeof(TrustData)),
        dwUIChoice = 2,            // WTD_UI_NONE
        fdwRevocationChecks = 0,   // WTD_REVOKE_NONE
        dwUnionChoice = 1,         // WTD_CHOICE_FILE
        pFile = pFile,
        dwStateAction = 0,         // WTD_STATEACTION_IGNORE: nothing to close afterwards
        dwProvFlags = 0x80,        // WTD_REVOCATION_CHECK_NONE
      };
      var action = GenericVerifyV2;
      return WinVerifyTrust(new IntPtr(-1), ref action, ref data);
    } finally {
      Marshal.DestroyStructure(pFile, typeof(FileInfo));
      Marshal.FreeHGlobal(pFile);
    }
  }
}
"@
}
$CERT_E_UNTRUSTEDROOT = 0x800B0109

if ($Thumbprint -notmatch '^[0-9A-Fa-f]{40}$') { throw "The expected thumbprint is not a SHA-1 thumbprint: '$Thumbprint'." }
foreach ($file in $Path) {
  $name = Split-Path $file -Leaf
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "$name is not there." }
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $signer = $signature.SignerCertificate
  if ($signature.Status -eq "NotSigned" -or -not $signer) { throw "$name is not signed." }
  if ($signature.Status -eq "HashMismatch") { throw "$name was changed after it was signed." }
  if ($signer.Thumbprint -ne $Thumbprint.ToUpperInvariant()) { throw "$name is signed by another certificate ($($signer.Subject), $($signer.Thumbprint))." }
  $verdict = [SwitchyardTrust]::Verify((Resolve-Path -LiteralPath $file).ProviderPath)
  $code = "0x{0:X8}" -f $verdict
  if ($signature.Status -eq "Valid" -and $verdict -eq 0) { Write-Host "$name is signed by $($signer.Subject)."; continue }
  if ($signature.Status -ne "UnknownError" -or $verdict -ne $CERT_E_UNTRUSTEDROOT) {
    throw "$name does not verify: $($signature.Status), $($signature.StatusMessage) (Windows says $code)"
  }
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
