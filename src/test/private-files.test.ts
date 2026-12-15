import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, chown, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ensurePrivateDirectory, securePrivateFile } from "../lib/private-files.ts";
import { PrivateWriteError, SessionStore, writePrivateFile } from "../lib/session-store.ts";

const execute = promisify(execFile);

async function temporaryDirectory(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "advanced-private-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function acl(path: string) {
  const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$path = $env:ADVANCED_PROVIDER_TEST_PATH
$acl = if ([IO.Directory]::Exists($path)) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
[Console]::WriteLine(([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value, [int]$acl.AreAccessRulesProtected -join '|'))
foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  [Console]::WriteLine(($rule.IdentityReference.Value, [int]$rule.FileSystemRights, [int]($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow), [int]$rule.IsInherited, [int]$rule.InheritanceFlags, [int]$rule.PropagationFlags -join '|'))
}
`], { windowsHide: true, env: { ...process.env, ADVANCED_PROVIDER_TEST_PATH: path } });
  const [identity, ...rules] = stdout.trim().split(/\r?\n/);
  const [sid, owner, protectedFlag] = identity.split("|");
  return {
    sid, owner, protected: protectedFlag === "1",
    rules: rules.map((line) => {
      const [sid, rights, allow, inherited, inheritance, propagation] = line.split("|");
      return { sid, rights: Number(rights), allow: allow === "1", inherited: inherited === "1", inheritance: Number(inheritance), propagation: Number(propagation) };
    }),
  };
}

async function assertPrivate(path: string, directory: boolean) {
  if (process.platform === "win32") {
    const actual = await acl(path);
    assert.equal(actual.owner, actual.sid);
    assert.equal(actual.protected, true);
    assert.deepEqual(actual.rules, [{ sid: actual.sid, rights: 2032127, allow: true, inherited: false, inheritance: directory ? 3 : 0, propagation: 0 }]);
  } else {
    const actual = await lstat(path);
    assert.equal(actual.uid, process.getuid!());
    assert.equal(actual.mode & 0o7777, directory ? 0o700 : 0o600);
  }
}

test("private permissions tighten only the dedicated directory and file", async (t) => {
  const root = await temporaryDirectory(t), directory = join(root, "private [literal] ' path"), path = join(directory, "options.json");
  await ensurePrivateDirectory(directory);
  if (process.platform !== "win32") await chmod(directory, 0o755);
  const parentBefore = process.platform === "win32" ? await acl(root) : (await stat(root)).mode;
  await ensurePrivateDirectory(directory);
  await assertPrivate(directory, true);
  await writePrivateFile(path, "{}");
  if (process.platform !== "win32") await chmod(path, 0o644);
  if (process.platform === "win32") {
    const inherited = await acl(path);
    assert.equal(inherited.owner, inherited.sid);
    assert.deepEqual(inherited.rules, [{ sid: inherited.sid, rights: 2032127, allow: true, inherited: true, inheritance: 0, propagation: 0 }]);
  }
  await securePrivateFile(path);
  await assertPrivate(path, false);
  const parentAfter = process.platform === "win32" ? await acl(root) : (await stat(root)).mode;
  assert.deepEqual(parentAfter, parentBefore);
});

test("Windows removes other principals from existing current-user ACLs", { skip: process.platform !== "win32" }, async (t) => {
  const root = await temporaryDirectory(t), directory = join(root, "private"), path = join(directory, "options.json");
  await ensurePrivateDirectory(directory);
  await writePrivateFile(path, "preserved");
  await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
foreach ($path in ($env:ADVANCED_PROVIDER_TEST_DIRECTORY, $env:ADVANCED_PROVIDER_TEST_FILE)) {
  $directory = [IO.Directory]::Exists($path)
  $acl = if ($directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::Read, [Security.AccessControl.AccessControlType]::Allow)
  [void]$acl.AddAccessRule($rule)
  if ($directory) { [IO.Directory]::SetAccessControl($path, $acl) } else { [IO.File]::SetAccessControl($path, $acl) }
}
`], { windowsHide: true, env: { ...process.env, ADVANCED_PROVIDER_TEST_DIRECTORY: directory, ADVANCED_PROVIDER_TEST_FILE: path } });
  assert.ok((await acl(directory)).rules.some((rule) => rule.sid === "S-1-1-0"));
  assert.ok((await acl(path)).rules.some((rule) => rule.sid === "S-1-1-0"));
  await ensurePrivateDirectory(directory);
  await securePrivateFile(path);
  await assertPrivate(directory, true);
  await assertPrivate(path, false);
  assert.equal(await readFile(path, "utf8"), "preserved");
});

test("Windows rejects preexisting foreign owners without taking ownership", { skip: process.platform !== "win32" }, async (t) => {
  const root = await temporaryDirectory(t), directory = join(root, "foreign"), file = join(root, "foreign.json");
  await mkdir(directory);
  await writeFile(file, "preserved");
  const directoryBefore = await acl(directory), fileBefore = await acl(file);
  if (directoryBefore.owner === directoryBefore.sid || fileBefore.owner === fileBefore.sid) {
    t.skip("Windows token defaults to current-user ownership; no foreign-owner fixture available"); return;
  }
  await assert.rejects(ensurePrivateDirectory(directory));
  await assert.rejects(securePrivateFile(file));
  assert.deepEqual(await acl(directory), directoryBefore);
  assert.deepEqual(await acl(file), fileBefore);
  assert.equal(await readFile(file, "utf8"), "preserved");
});

test("private directory creation and atomic replacements retain private access", async (t) => {
  const root = await temporaryDirectory(t), directory = join(root, "private"), path = join(directory, "options.json");
  await ensurePrivateDirectory(directory);
  await assertPrivate(directory, true);
  await writePrivateFile(path, '{"providers":{}}\n');
  await writePrivateFile(path, '{"providers":{"changed":{}}}\n');
  assert.equal(await readFile(path, "utf8"), '{"providers":{"changed":{}}}\n');
  assert.deepEqual(await readdir(directory), ["options.json"]);
  if (process.platform === "win32") {
    const actual = await acl(path);
    assert.equal(actual.owner, actual.sid);
    assert.deepEqual(actual.rules, [{ sid: actual.sid, rights: 2032127, allow: true, inherited: true, inheritance: 0, propagation: 0 }]);
  } else await assertPrivate(path, false);
});

test("private paths reject wrong entry types without modifying contents", async (t) => {
  const root = await temporaryDirectory(t), file = join(root, "file"), directory = join(root, "directory");
  await writeFile(file, "preserved");
  await mkdir(directory);
  await assert.rejects(ensurePrivateDirectory(file));
  await assert.rejects(securePrivateFile(directory));
  await assert.rejects(securePrivateFile(join(root, "missing")), { code: "ENOENT" });
  assert.equal(await readFile(file, "utf8"), "preserved");
});

test("private directories reject symlinks and Windows junctions", async (t) => {
  const root = await temporaryDirectory(t), target = join(root, "target"), link = join(root, "link");
  await mkdir(target);
  await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
  const before = process.platform === "win32" ? await acl(target) : (await stat(target)).mode;
  await assert.rejects(ensurePrivateDirectory(link));
  const after = process.platform === "win32" ? await acl(target) : (await stat(target)).mode;
  assert.deepEqual(after, before);
});

test("private files reject symlinks when supported", async (t) => {
  const root = await temporaryDirectory(t), target = join(root, "target"), link = join(root, "link");
  await writeFile(target, "preserved");
  try { await symlink(target, link, "file"); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.skip("file symlinks require Windows developer mode or privilege"); return; }
    throw error;
  }
  await assert.rejects(securePrivateFile(link));
  assert.equal(await readFile(target, "utf8"), "preserved");
});

test("POSIX private entries reject a foreign owner without changing permissions", { skip: process.platform === "win32" || process.getuid?.() !== 0 }, async (t) => {
  const root = await temporaryDirectory(t), directory = join(root, "foreign"), file = join(root, "foreign.json");
  await mkdir(directory, { mode: 0o755 });
  await writeFile(file, "preserved", { mode: 0o644 });
  await chown(directory, 1, 1);
  await chown(file, 1, 1);
  const directoryMode = (await stat(directory)).mode, fileMode = (await stat(file)).mode;
  await assert.rejects(ensurePrivateDirectory(directory), /not owned/);
  await assert.rejects(securePrivateFile(file), /not owned/);
  assert.equal((await stat(directory)).mode, directoryMode);
  assert.equal((await stat(file)).mode, fileMode);
});

test("pre-commit write errors keep the destination intact and remove temporary files", async (t) => {
  const root = await temporaryDirectory(t), target = join(root, "options.json");
  await mkdir(target);
  await writeFile(join(target, "preserved"), "original");
  await assert.rejects(writePrivateFile(target, "replacement"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof PrivateWriteError));
    return true;
  });
  assert.equal(await readFile(join(target, "preserved"), "utf8"), "original");
  assert.deepEqual(await readdir(root), ["options.json"]);
});

test("SessionStore preserves its record envelope when using atomic private writes", async (t) => {
  const root = await temporaryDirectory(t), store = new SessionStore(root);
  await store.start();
  await store.put("namespace", "kind", "id", { secret: "fixture" });
  assert.deepEqual(JSON.parse(await readFile(store.path("namespace", "kind", "id"), "utf8")), {
    version: 1, namespace: "namespace", kind: "kind", id: "id", value: { secret: "fixture" },
  });
  assert.deepEqual(await store.get("namespace", "kind", "id"), { secret: "fixture" });
});

test("directory sync failures report a committed write and still reject session writes", { skip: process.platform === "win32" }, async (t) => {
  const root = await temporaryDirectory(t), path = join(root, "options.json"), handle = await open(root, "r");
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const originalSync = prototype.sync, failure = new Error("directory sync unavailable");
  t.mock.method(prototype, "sync", async function (this: FileHandle) {
    if ((await this.stat()).isDirectory()) throw failure;
    return originalSync.call(this);
  });
  const committed = (error: unknown) => {
    assert.ok(error instanceof PrivateWriteError);
    assert.equal(error.committed, true);
    assert.equal(error.cause, failure);
    return true;
  };
  await writeFile(path, "original");
  await assert.rejects(writePrivateFile(path, "committed replacement"), committed);
  assert.equal(await readFile(path, "utf8"), "committed replacement");
  const store = new SessionStore(root);
  await assert.rejects(store.put("namespace", "kind", "id", { committed: true }), committed);
  assert.deepEqual(await store.get("namespace", "kind", "id"), { committed: true });
  assert.ok((await readdir(root)).every((name) => !name.endsWith(".tmp")));
});
