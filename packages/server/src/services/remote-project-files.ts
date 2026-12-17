import crypto from "node:crypto";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { FileIdentity } from "@colab-deck/shared";
import type { ColabBackendAdapter } from "../colab/adapter.js";
import { WORKSPACE_PY } from "../colab/workspace-scripts.js";
import type { DriveSyncService } from "./drive-sync.js";
import { relativeFile } from "./project-files.js";

const digest = (content: Buffer) =>
  crypto.createHash("sha256").update(content).digest("hex");
const pythonCommand = (script: string) =>
  "python3 -c 'import base64;exec(base64.b64decode(\"" +
  Buffer.from(script).toString("base64") +
  "\"))'";

export class RemoteProjectFiles {
  constructor(
    private readonly adapter: () => ColabBackendAdapter,
    private readonly drive: DriveSyncService,
  ) {}

  private validate(root: string, files: string[]): void {
    const prefix = [
      "/content/drive/MyDrive/",
      "/content/drive/My Drive/",
      "/content/colabdeck-runs/",
    ].find((p) => root.startsWith(p));
    if (!prefix) throw new Error("Invalid project storage root");
    relativeFile(root.slice(prefix.length));
    files.forEach(relativeFile);
  }

  async python<T>(runtimeId: string, script: string): Promise<T> {
    const result = await this.adapter().executeCommand(runtimeId, {
      command: pythonCommand(WORKSPACE_PY + "\n" + script),
      cwd: "/content",
      timeoutMs: 300000,
    });
    if (result.exitCode !== 0)
      throw new Error(result.stderr || "Remote filesystem operation failed");
    return JSON.parse(
      result.stdout.trim().split(/\r?\n/).at(-1) || "null",
    ) as T;
  }

  async environment(runtimeId: string): Promise<{
    python: string;
    platform: string;
    packages: Record<string, string>;
  }> {
    if (this.adapter().isMock)
      return { python: "mock", platform: "mock", packages: {} };
    return this.python(
      runtimeId,
      `import sys, platform, importlib.metadata
packages={d.metadata['Name']:d.version for d in importlib.metadata.distributions() if d.metadata['Name']}
print(json.dumps({'python':sys.version,'platform':platform.platform(),'packages':packages}))`,
    );
  }

  private async prepareTarget(
    runtimeId: string,
    root: string,
    relative: string,
  ): Promise<void> {
    this.validate(root, [relative]);
    if (!this.adapter().isMock)
      await this.python(
        runtimeId,
        `root, relative = ${JSON.stringify([root, relative])}
_cd_no_links(root)
_cd_no_links(os.path.join(root,relative))
_cd_no_links(os.path.join(root,'.staging'))
os.makedirs(os.path.join(root,'.staging'),exist_ok=True)
print(json.dumps(True))`,
      );
  }

  async ensureDrive(runtimeId:string):Promise<void> {
    const state=await this.adapter().verifyWorkspace(runtimeId);
    if(!state.driveMounted)throw new Error('Persistent Drive mount is not verified');
  }

  async inspect(
    runtimeId: string,
    root: string,
    files: string[],
  ): Promise<Record<string, FileIdentity | null>> {
    this.validate(root, files);
    if (!this.adapter().isMock)
      return this.python(
        runtimeId,
        `root, paths = ${JSON.stringify([root, files])}
result = {}
_cd_no_links(root)
for relative in paths:
    p = os.path.join(root, relative)
    _cd_no_links(p)
    result[relative] = {'path': relative, 'size': os.path.getsize(p), 'sha256': _cd_hash(p)} if os.path.lexists(p) else None
print(json.dumps(result))`,
      );
    const result: Record<string, FileIdentity | null> = {};
    for (const relative of files) {
      try {
        const { buffer } = await this.adapter().readFile({
          runtimeId,
          channel: "runtime_ssd",
          filePath: root + "/" + relative,
        });
        result[relative] = {
          path: relative,
          size: buffer.length,
          sha256: digest(buffer),
        };
      } catch (error) {
        if ((error as { httpStatus?: number }).httpStatus !== 404) throw error;
        result[relative] = null;
      }
    }
    return result;
  }

  async upload(
    runtimeId: string,
    root: string,
    item: FileIdentity,
    localFile: string,
    expected?: string,
    signal?: AbortSignal,
  ): Promise<number> {
    this.validate(root, [item.path]);
    await this.prepareTarget(runtimeId, root, item.path);
    const staged = root + "/.staging/" + crypto.randomUUID();
    signal?.throwIfAborted();
    const stream = fs.createReadStream(localFile, { signal });
    try {
      await this.drive.uploadFileStream({
        runtimeId,
        channel: "runtime_ssd",
        filePath: staged,
        stream,
        totalBytes: item.size,
        signal,
      });
    } finally {
      stream.destroy();
    }
    await this.promote(runtimeId, staged, root, item, expected);
    return item.size;
  }

  async promote(
    runtimeId: string,
    staged: string,
    root: string,
    item: FileIdentity,
    expected?: string,
  ): Promise<void> {
    this.validate(root, [item.path]);
    if (!staged.startsWith(root + "/.staging/") ||
        !/^[a-f0-9-]{36}$/.test(staged.slice((root + "/.staging/").length)))
      throw new Error("Staging path outside project");
    const target = root + "/" + item.path;
    if (!this.adapter().isMock) {
      await this.python(
        runtimeId,
        `src, dst, digest, previous = ${JSON.stringify([staged, target, item.sha256, expected ?? ""])}
_cd_no_links(src); _cd_no_links(dst)
if _cd_hash(src) != digest: raise RuntimeError('Uploaded hash mismatch')
exists = os.path.lexists(dst)
if exists and _cd_hash(dst) == digest:
    os.unlink(src)
    print(json.dumps(True))
    raise SystemExit(0)
if exists and _cd_hash(dst) != previous: raise RuntimeError('Destination changed since preview')
if not exists and previous: raise RuntimeError('Destination disappeared since preview')
os.makedirs(os.path.dirname(dst), exist_ok=True)
if exists:
    backup = ${JSON.stringify(root)} + '/.versions/' + previous + '/' + ${JSON.stringify(item.path)}
    _cd_no_links(backup); os.makedirs(os.path.dirname(backup), exist_ok=True)
    if not os.path.exists(backup): shutil.copyfile(dst, backup)
    if _cd_hash(backup) != previous: raise RuntimeError('Backup hash mismatch')
    with open(backup,'rb') as saved: os.fsync(saved.fileno())
os.replace(src, dst)
with open(dst,'rb') as saved: os.fsync(saved.fileno())
if _cd_hash(dst) != digest: raise RuntimeError('Committed hash mismatch')
print(json.dumps(True))`,
      );
      return;
    }
    const current = (await this.inspect(runtimeId, root, [item.path]))[
      item.path
    ];
    const { buffer } = await this.adapter().readFile({
      runtimeId,
      channel: "runtime_ssd",
      filePath: staged,
    });
    if (digest(buffer) !== item.sha256)
      throw new Error("Uploaded hash mismatch");
    if (current?.sha256 === item.sha256) {
      await this.adapter().deletePath({ runtimeId, channel: "runtime_ssd", targetPath: staged });
      return;
    }
    if ((current?.sha256 ?? "") !== (expected ?? ""))
      throw new Error("Destination changed since preview");
    if (current) {
      const { buffer: old } = await this.adapter().readFile({
        runtimeId,
        channel: "runtime_ssd",
        filePath: target,
      });
      await this.adapter().writeFile({
        runtimeId,
        channel: "runtime_ssd",
        filePath: root + "/.versions/" + current.sha256 + "/" + item.path,
        content: old,
      });
      await this.adapter().deletePath({
        runtimeId,
        channel: "runtime_ssd",
        targetPath: target,
      });
    }
    await this.adapter().renamePath({
      runtimeId,
      channel: "runtime_ssd",
      oldPath: staged,
      newPath: target,
    });
  }

  async copy(
    runtimeId: string,
    source: string,
    target: string,
    files: FileIdentity[],
  ): Promise<void> {
    this.validate(
      source,
      files.map((f) => f.path),
    );
    this.validate(
      target,
      files.map((f) => f.path),
    );
    for (const item of files) {
      const current = (await this.inspect(runtimeId, target, [item.path]))[
        item.path
      ];
      if (current?.sha256 === item.sha256) continue;
      if (current) throw new Error("Restore conflict: " + item.path);
      await this.prepareTarget(runtimeId, target, item.path);
      const staged = target + "/.staging/" + crypto.randomUUID();
      if (!this.adapter().isMock) {
        await this.python(
          runtimeId,
          `src, dst, digest = ${JSON.stringify([source + "/" + item.path, staged, item.sha256])}
_cd_no_links(src); _cd_no_links(dst)
if _cd_hash(src) != digest: raise RuntimeError('Source identity mismatch')
os.makedirs(os.path.dirname(dst), exist_ok=True)
with open(src,'rb') as r, open(dst,'xb') as w:
    shutil.copyfileobj(r,w,1024*1024); w.flush(); os.fsync(w.fileno())
print(json.dumps(True))`,
        );
      } else {
        const { buffer } = await this.adapter().readFile({
          runtimeId,
          channel: "runtime_ssd",
          filePath: source + "/" + item.path,
        });
        await this.adapter().writeFile({
          runtimeId,
          channel: "runtime_ssd",
          filePath: staged,
          content: buffer,
        });
      }
      await this.promote(runtimeId, staged, target, item);
    }
  }

  async writeJson(
    runtimeId: string,
    root: string,
    relative: string,
    value: unknown,
  ): Promise<FileIdentity> {
    this.validate(root, [relative]);
    const buffer = Buffer.from(JSON.stringify(value, null, 2) + "\n");
    const item = {
      path: relative,
      size: buffer.length,
      sha256: digest(buffer),
    };
    const existing = (await this.inspect(runtimeId, root, [relative]))[
      relative
    ];
    if (existing?.sha256 === item.sha256) return item;
    if (existing) {
      const read = await this.readJson(runtimeId, root, relative);
      if (read && isDeepStrictEqual(read.value, value)) return read.identity;
      throw new Error("Immutable metadata conflict: " + relative);
    }
    return this.writeContent(runtimeId, root, relative, buffer);
  }

  /** Jupyter Contents does not create parent directories: stage, verify, then promote. */
  async writeContent(runtimeId: string, root: string, relative: string, buffer: Buffer): Promise<FileIdentity> {
    this.validate(root, [relative]);
    const item = { path: relative, size: buffer.length, sha256: digest(buffer) };
    const existing = (await this.inspect(runtimeId, root, [relative]))[relative];
    if (existing?.sha256 === item.sha256) return existing;
    if (existing) throw new Error("Immutable content conflict: " + relative);
    await this.prepareTarget(runtimeId, root, relative);
    const staged = root + "/.staging/" + crypto.randomUUID();
    await this.adapter().writeFile({
      runtimeId,
      channel: "runtime_ssd",
      filePath: staged,
      content: buffer,
    });
    await this.promote(runtimeId, staged, root, item);
    return item;
  }

  /** Bounded metadata read whose content is checked against its file identity. */
  async readJson(runtimeId: string, root: string, relative: string): Promise<
    { value: unknown; identity: FileIdentity } | null
  > {
    this.validate(root, [relative]);
    const limit = 1024 * 1024;
    if (!this.adapter().isMock) return this.python(runtimeId, `
p=${JSON.stringify(root + "/" + relative)}
_cd_no_links(p)
if not os.path.lexists(p):
    print(json.dumps(None))
else:
    if os.path.getsize(p)>${limit}:raise RuntimeError('Metadata size limit exceeded')
    expected=_cd_hash(p)
    with open(p,'rb') as f:raw=f.read(${limit + 1})
    if len(raw)>${limit} or hashlib.sha256(raw).hexdigest()!=expected or _cd_hash(p)!=expected:
        raise RuntimeError('Metadata changed during read')
    print(json.dumps({'value':json.loads(raw),'identity':{'path':${JSON.stringify(relative)},'size':len(raw),'sha256':expected}}))`);
    const identity = (await this.inspect(runtimeId, root, [relative]))[relative];
    if (!identity) return null;
    if (identity.size > limit) throw new Error("Metadata size limit exceeded");
    const { buffer } = await this.adapter().readFile({runtimeId, channel: "runtime_ssd", filePath: root + "/" + relative});
    if (buffer.length > limit || digest(buffer) !== identity.sha256) throw new Error("Metadata changed during read");
    return { value: JSON.parse(buffer.toString("utf8")), identity };
  }

  async restoreInputs(
    runtimeId: string,
    assetsRoot: string,
    target: string,
    files: FileIdentity[],
  ): Promise<void> {
    const available = await this.inspect(
      runtimeId,
      assetsRoot,
      files.map((f) => f.path),
    );
    for (const item of files) {
      const source =
        available[item.path]?.sha256 === item.sha256
          ? assetsRoot
          : assetsRoot + "/.versions/" + item.sha256;
      await this.copy(runtimeId, source, target, [item]);
    }
  }
}
