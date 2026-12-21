import { execFile } from "node:child_process";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const privateDirectories = new Set<string>();
const pendingDirectories = new Map<string, Promise<void>>();

// No path is interpolated into PowerShell source. The .NET filesystem APIs
// treat paths literally and do not depend on optional PowerShell modules.
const windowsPermissions = `
$ErrorActionPreference = 'Stop'
try {
  $path = $env:ADVANCED_PROVIDER_PRIVATE_PATH
  $isDirectory = $env:ADVANCED_PROVIDER_PRIVATE_KIND -eq 'directory'
  $created = $env:ADVANCED_PROVIDER_PRIVATE_NEW -eq 'true'
  $attributes = [IO.File]::GetAttributes($path)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or (($attributes -band [IO.FileAttributes]::Directory) -ne 0) -ne $isDirectory) { throw 'Invalid private path' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = if ($isDirectory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
  # Elevated Windows tokens default to Administrators as owner. Only entries
  # just created by this process may be assigned to the actual current SID.
  if ($created) { $acl.SetOwner($sid) }
  elseif ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Invalid private owner' }
  if ($created -and -not $isDirectory) {
    [IO.File]::SetAccessControl($path, $acl)
    if ([IO.File]::GetAccessControl($path).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Invalid private owner' }
    return
  }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  $inheritance = [Security.AccessControl.InheritanceFlags]::None
  if ($isDirectory) { $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' }
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
  [void]$acl.AddAccessRule($rule)
  if ($isDirectory) { [IO.Directory]::SetAccessControl($path, $acl) } else { [IO.File]::SetAccessControl($path, $acl) }
  $actual = if ($isDirectory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
  $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or -not $actual.AreAccessRulesProtected -or $rules.Count -ne 1) { throw 'Invalid private ACL' }
  $access = $rules[0]
  if ($access.IdentityReference.Value -ne $sid.Value -or $access.IsInherited -or $access.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $access.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $access.InheritanceFlags -ne $inheritance -or $access.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'Invalid private ACL' }
} catch { exit 1 }
`;

async function secureWindows(path: string, directory: boolean, created: boolean): Promise<void> {
  try {
    await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsPermissions], {
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, ADVANCED_PROVIDER_PRIVATE_PATH: path, ADVANCED_PROVIDER_PRIVATE_KIND: directory ? "directory" : "file", ADVANCED_PROVIDER_PRIVATE_NEW: String(created) },
    });
  } catch { throw new Error("private filesystem permissions could not be established"); }
}

async function secure(path: string, directory: boolean, created = false): Promise<void> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || (directory ? !entry.isDirectory() : !entry.isFile())) throw new Error("invalid private filesystem entry");
  if (process.platform === "win32") await secureWindows(path, directory, created);
  else {
    if (entry.uid !== process.getuid!()) throw new Error("private filesystem entry is not owned by the current user");
    await chmod(path, directory ? 0o700 : 0o600);
  }
}

// Only call immediately after an exclusive creation owned by this process.
// Preserve the inherited directory ACL rather than introducing file rules.
export async function initializePrivateFile(path: string): Promise<void> {
  const absolute = resolve(path);
  if (process.platform === "win32" && privateDirectories.has(dirname(absolute))) await secureWindows(absolute, false, true);
}

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  const path = resolve(directory);
  const pending = pendingDirectories.get(path);
  if (pending) return pending;
  const work = (async () => {
    const created = await mkdir(path, { recursive: true, mode: 0o700 });
    await secure(path, true, created !== undefined);
    privateDirectories.add(path);
  })();
  pendingDirectories.set(path, work);
  try { await work; } finally { pendingDirectories.delete(path); }
}

export async function securePrivateFile(path: string): Promise<void> {
  await secure(resolve(path), false);
}
