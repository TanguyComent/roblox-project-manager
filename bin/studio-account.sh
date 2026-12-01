#!/usr/bin/env bash
# studio-account.sh - affiche ou change le compte Roblox Studio actif (Windows, Git Bash)
#
# Usage:
#   ./studio-account.sh                      # affiche le compte actif et les comptes connus
#   ./studio-account.sh <userid>             # change le compte actif (les Studio deja ouverts gardent le leur, a verifier)
#   ./studio-account.sh <userid> --launch    # change le compte puis lance Studio
#
# Ce que fait le script: il ecrit uniquement l'entree "RobloxStudioAuthuserid" du
# Gestionnaire d'identifiants Windows (un simple identifiant, pas un secret).
# Il ne lit, ne copie et ne modifie aucun jeton ni cookie.
# Refuse de continuer si le compte cible n'a pas de session memorisee. Avertit si un Studio est ouvert.

set -euo pipefail

USERID=""
LAUNCH=0
for a in "$@"; do
  case "$a" in
    --launch) LAUNCH=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *[!0-9]*) echo "Argument invalide: '$a' (attendu: un userid numerique ou --launch)" >&2; exit 1 ;;
    *) USERID="$a" ;;
  esac
done

if [[ -n "$USERID" ]]; then
  MODE=set
  if MSYS_NO_PATHCONV=1 tasklist /FI "IMAGENAME eq RobloxStudioBeta.exe" /NH 2>/dev/null | grep -qi "RobloxStudioBeta"; then
    echo "Attention: un Studio est deja ouvert. Il devrait garder son compte actuel en memoire;" >&2
    echo "seules les instances lancees apres ce changement utiliseront le nouveau compte." >&2
  fi
else
  MODE=show
  [[ $LAUNCH -eq 1 ]] && { echo "--launch demande un userid." >&2; exit 1; }
fi

PS1_FILE="$(mktemp --suffix=.ps1)"
trap 'rm -f "$PS1_FILE"' EXIT

cat > "$PS1_FILE" <<'PS'
param([string]$Mode, [string]$UserId)

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class StudioCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type; public IntPtr TargetName; public IntPtr Comment;
    public long LastWritten; public uint BlobSize; public IntPtr Blob; public uint Persist;
    public uint AttrCount; public IntPtr Attrs; public IntPtr Alias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredReadW(string target, uint type, uint flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredWriteW(ref CREDENTIAL cred, uint flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredEnumerateW(string filter, uint flags, out uint count, out IntPtr creds);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);

  public static bool Exists(string target) {
    IntPtr p; if (!CredReadW(target, 1, 0, out p)) return false; CredFree(p); return true;
  }
  public static string ReadText(string target) {
    IntPtr p; if (!CredReadW(target, 1, 0, out p)) return null;
    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    byte[] b = new byte[c.BlobSize]; if (c.BlobSize > 0) Marshal.Copy(c.Blob, b, 0, (int)c.BlobSize);
    CredFree(p); return Encoding.UTF8.GetString(b);
  }
  public static bool WriteText(string target, string text) {
    IntPtr p; if (!CredReadW(target, 1, 0, out p)) return false;
    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    byte[] b = Encoding.UTF8.GetBytes(text);
    IntPtr blob = Marshal.AllocHGlobal(b.Length); Marshal.Copy(b, 0, blob, b.Length);
    c.Blob = blob; c.BlobSize = (uint)b.Length;
    bool ok = CredWriteW(ref c, 0);
    Marshal.FreeHGlobal(blob); CredFree(p); return ok;
  }
  // Ids des comptes ayant une session memorisee (on ne lit que le NOM de l'entree)
  public static List<string> KnownIds(string prefix) {
    var res = new List<string>(); uint n; IntPtr arr;
    if (!CredEnumerateW(prefix + "oauth2RefreshToken*", 0, out n, out arr)) return res;
    for (int i = 0; i < n; i++) {
      IntPtr p = Marshal.ReadIntPtr(arr, i * IntPtr.Size);
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      string t = Marshal.PtrToStringUni(c.TargetName);
      res.Add(t.Substring((prefix + "oauth2RefreshToken").Length));
    }
    CredFree(arr); return res;
  }
}
'@

$prefix = 'https://www.roblox.com:RobloxStudioAuth'
$cur = [StudioCred]::ReadText($prefix + 'userid')
if ($null -eq $cur) { Write-Host 'Entree RobloxStudioAuthuserid introuvable: Studio est-il connecte sur cette machine ?'; exit 4 }

if ($Mode -eq 'show') {
  Write-Host "Compte actif : $cur"
  Write-Host 'Comptes avec session memorisee :'
  foreach ($id in [StudioCred]::KnownIds($prefix)) {
    $mark = ''; if ($id -eq $cur) { $mark = '  <- actif' }
    Write-Host "  $id$mark"
  }
  exit 0
}

if ($UserId -eq $cur) { Write-Host "Le compte $UserId est deja actif. Rien a faire."; exit 0 }
if (-not [StudioCred]::Exists($prefix + 'oauth2RefreshToken' + $UserId)) {
  Write-Host "Aucune session memorisee pour $UserId sur cette machine: connecte-toi une fois a la main dans Studio (Ajouter un compte)."
  exit 2
}
if (-not [StudioCred]::WriteText($prefix + 'userid', $UserId)) { Write-Host 'Ecriture refusee par Windows.'; exit 5 }
Write-Host "OK: compte actif $cur -> $UserId"
Write-Host "Pour revenir en arriere: ./studio-account.sh $cur"
PS

POWERSHELL=powershell.exe
"$POWERSHELL" -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "$PS1_FILE")" -Mode "$MODE" -UserId "${USERID:-0}"

if [[ $LAUNCH -eq 1 ]]; then
  EXE="$(ls -t "$(cygpath -u "$LOCALAPPDATA")"/Roblox/Versions/*/RobloxStudioBeta.exe 2>/dev/null | head -n1 || true)"
  if [[ -z "$EXE" ]]; then echo "RobloxStudioBeta.exe introuvable dans Versions." >&2; exit 6; fi
  echo "Lancement de Studio..."
  "$POWERSHELL" -NoProfile -Command "Start-Process -FilePath '$(cygpath -w "$EXE")'"
fi
