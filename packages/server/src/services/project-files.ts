import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileIdentity, ProjectConfig } from "@colab-deck/shared";
import { DEFAULT_EXCLUDES } from "./local-file-sync.js";

const PRIVATE_NAMES =
  /^(?:\.git|\.colabdeck|\.staging|\.versions|\.env(?:\..*)?|\.ssh|\.aws|\.config|node_modules|\.venv|venv|__pycache__|master\.key|colab-deck\.db(?:-.*)?|id_rsa|id_ed25519|application_default_credentials\.json|(?:credentials|secrets)(?:\..*)?|.*\.(?:pem|p12|pfx|key)|.*(?:oauth|token|service.account|cookie).*\.json)$/i;

export function relativeFile(value: string): string {
  if (
    !value ||
    value.includes("\\") ||
    value.includes(":") ||
    value.includes("\0") ||
    value.startsWith("/") ||
    value.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw new Error("Unsafe relative path: " + value);
  return value;
}

function match(file: string, pattern: string): boolean {
  if (pattern === "**" || pattern === "**/*") return true;
  let regex = "";
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.slice(i, i + 3) === "**/") {
      regex += "(?:.*/)?";
      i += 2;
    } else if (pattern.slice(i, i + 2) === "**") {
      regex += ".*";
      i++;
    } else if (pattern[i] === "*") regex += "[^/]*";
    else regex += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const expression = new RegExp("^" + regex + "$");
  return (
    expression.test(file) ||
    (!pattern.includes("/") && file.split("/").some((p) => expression.test(p)))
  );
}

export async function assertLocalPath(
  root: string,
  relative?: string,
): Promise<string> {
  const absolute = path.resolve(root);
  if (absolute === path.parse(absolute).root)
    throw new Error("A project cannot be a drive root");
  const target = relative
    ? path.join(absolute, ...relativeFile(relative).split("/"))
    : absolute;
  let probe = target;
  while (true) {
    try {
      if ((await fs.promises.lstat(probe)).isSymbolicLink())
        throw new Error("Symlinks and junctions are excluded: " + probe);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return target;
}

export async function hashLocal(file: string): Promise<FileIdentity> {
  const before = await fs.promises.lstat(file);
  if (!before.isFile() || before.isSymbolicLink())
    throw new Error("Expected a regular file");
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  const after = await fs.promises.lstat(file);
  if (
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.ino !== after.ino
  )
    throw new Error("File changed while hashing: " + file);
  return { path: file, size: after.size, sha256: hash.digest("hex") };
}

export async function projectManifest(
  project: ProjectConfig,
): Promise<FileIdentity[]> {
  const root = await assertLocalPath(project.localRoot);
  const manifest: FileIdentity[] = [];
  let total = 0;
  const walk = async (folder: string, prefix: string): Promise<void> => {
    const entries = await fs.promises.readdir(folder, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (
        PRIVATE_NAMES.test(entry.name) ||
        DEFAULT_EXCLUDES.some((p) => match(relative, p)) ||
        project.exclude.some((p) => match(relative, p))
      )
        continue;
      if (entry.isSymbolicLink())
        throw new Error("Symlink/junction in project: " + relative);
      const file = await assertLocalPath(root, relative);
      if (entry.isDirectory()) await walk(file, relative + "/");
      else if (
        entry.isFile() &&
        project.include.some((p) => match(relative, p))
      ) {
        const stat = await fs.promises.stat(file);
        total += stat.size;
        if (stat.size > project.maxFileBytes || total > project.maxTotalBytes)
          throw new Error(
            "Project synchronization exceeds configured size budget",
          );
        manifest.push({
          ...(await hashLocal(file)),
          path: relativeFile(relative),
        });
      }
    }
  };
  await walk(root, "");
  return manifest;
}
