# The password of the update signing key, kept in the Windows Credential Manager (a generic
# credential for this Windows user on this computer, named switchyard-update-signing-key).
# tools/protect-update-key.ts saves it there; app/tools/install.ps1 reads it to build an installer.
#   Dot-sourced: defines Get-UpdateKeyPassword (the password, or $null when none is saved) and
#                Save-UpdateKeyPassword.
#   Run:         -Read prints the password (fails when none is saved); -Save reads it from stdin.
# The password never appears on a command line.
param([switch]$Read, [switch]$Save, [string]$Target = "switchyard-update-signing-key")

if (-not ("SwitchyardCredential" -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SwitchyardCredential {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWrite(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr credential);
  const int GENERIC = 1, PERSIST_LOCAL_MACHINE = 2;
  public static string Read(string target) {
    IntPtr found;
    if (!CredRead(target, GENERIC, 0, out found)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(found, typeof(CREDENTIAL));
      return c.CredentialBlobSize == 0 ? "" : Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
    } finally { CredFree(found); }
  }
  public static void Write(string target, string secret) {
    var bytes = Encoding.Unicode.GetBytes(secret);
    var c = new CREDENTIAL { Type = GENERIC, TargetName = target, UserName = "tauri", Persist = PERSIST_LOCAL_MACHINE, CredentialBlobSize = bytes.Length, CredentialBlob = Marshal.AllocCoTaskMem(bytes.Length) };
    try {
      Marshal.Copy(bytes, 0, c.CredentialBlob, bytes.Length);
      if (!CredWrite(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeCoTaskMem(c.CredentialBlob); }
  }
}
"@
}

function Get-UpdateKeyPassword { [SwitchyardCredential]::Read($Target) }
function Save-UpdateKeyPassword([string]$Password) { [SwitchyardCredential]::Write($Target, $Password) }

if ($Read) {
  $password = Get-UpdateKeyPassword
  if ($null -eq $password) { [Console]::Error.WriteLine("No password is saved as '$Target'."); exit 1 }
  [Console]::Out.Write($password)
}
if ($Save) {
  $password = [Console]::In.ReadToEnd().TrimEnd("`r", "`n")
  if (-not $password) { [Console]::Error.WriteLine("No password was given on stdin."); exit 1 }
  Save-UpdateKeyPassword $password
}
