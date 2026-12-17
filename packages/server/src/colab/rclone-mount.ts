import type { DriveMountTimings } from '@colab-deck/shared';
import { WORKSPACE_PY } from './workspace-scripts.js';

export type RcloneMountResult =
  | { ok: true; method: 'rclone' | 'dfs_ephemeral'; timingsMs: DriveMountTimings }
  | { ok: false; code: string; blocked: boolean };

export const RCLONE_COMMON = String.raw`
import os, json, time, subprocess, shutil, socket, secrets, hashlib, tempfile, base64, urllib.request, zipfile
mount_point = "/content/drive/MyDrive"
drive_parent = "/content/drive"
private = "/dev/shm" if os.access("/dev/shm", os.W_OK) else "/tmp"
config = private + "/.colabdeck_rclone.conf"
state_file = config + ".state"

def _private_file(name, value):
    fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as dest:
        dest.write(value)

def _mounted_at(path):
    with open('/proc/mounts', encoding='utf-8') as mounts:
        for row in mounts:
            fields = row.split()
            if len(fields) > 2 and fields[1] == path:
                return fields[2]
    return None

def _state():
    with open(state_file, encoding='utf-8') as src:
        return json.load(src)

def _vfs_drained(stats):
    disk = stats.get("diskCache", {})
    return (disk.get("uploadsQueued") == 0 and disk.get("uploadsInProgress") == 0
            and disk.get("erroredFiles") == 0 and disk.get("outOfSpace") is False)

def _stats(state):
    port = int(state["port"])
    req = urllib.request.Request("http://127.0.0.1:%d/vfs/stats" % port, data=b"{}",
        headers={"Content-Type": "application/json", "Authorization": "Basic " + state["auth"]})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=3) as res:
        return json.load(res)
`;

export const RCLONE_MOUNT = String.raw`
def _prepare_binary():
    # Immutable release digest verified against the publisher's GitHub release metadata.
    name = "rclone-v1.75.2-linux-amd64"
    exe = "/usr/local/bin/colabdeck-rclone-1.75.2"
    if os.path.isfile(exe) and os.access(exe, os.X_OK):
        return exe, "existing", 0, 0
    start = time.monotonic()
    with tempfile.TemporaryDirectory() as tmp:
        archive = os.path.join(tmp, "rclone.zip")
        for source, url in [
            ("rclone", "https://downloads.rclone.org/v1.75.2/"),
            ("github", "https://github.com/rclone/rclone/releases/download/v1.75.2/")]:
            try:
                digest = hashlib.sha256()
                with urllib.request.urlopen(url + name + ".zip", timeout=12) as res, open(archive, "wb") as dest:
                    for block in iter(lambda: res.read(1024 * 1024), b""):
                        digest.update(block)
                        dest.write(block)
                if digest.hexdigest() == "349ac8fba6ff65d6247043f1750cdcb518ec5d500ef91463a10d37c0ccdf3702":
                    break
            except OSError:
                continue
        else:
            raise RuntimeError("RCLONE_DOWNLOAD_FAILED")
        extracted = time.monotonic()
        with zipfile.ZipFile(archive) as src, src.open(name + "/rclone") as stream:
            with tempfile.NamedTemporaryFile(dir=os.path.dirname(exe), delete=False) as dest:
                shutil.copyfileobj(stream, dest)
            os.chmod(dest.name, 0o755)
            os.replace(dest.name, exe)
        return exe, source, int((extracted-start)*1000), int((time.monotonic()-extracted)*1000)

def _prepare_fuse():
    if not shutil.which("fusermount3"):
        subprocess.run(["apt-get", "install", "-y", "-qq", "--no-install-recommends", "fuse3"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=50)
    if not shutil.which("fusermount3"):
        raise RuntimeError("FUSE_UNAVAILABLE")
    return "fusermount3"

def _mount(ini, binding):
    import concurrent.futures
    start = time.monotonic()
    timings = {"attempts": 0}
    mounted = _mounted_at(mount_point)
    if mounted:
        if "rclone" not in mounted or not os.path.isfile(state_file) or _state()["binding"] != binding:
            raise RuntimeError("MOUNT_CONFLICT")
        _stats(_state())
        method = "rclone"
    elif _mounted_at(drive_parent):
        method = "dfs_ephemeral"
    else:
        if os.path.lexists(state_file) or os.path.lexists(config):
            raise RuntimeError("UNCONFIRMED_MOUNT")
        if not os.path.exists("/dev/fuse"):
            raise RuntimeError("FUSE_UNAVAILABLE")
        _cd_no_links(mount_point)
        if os.path.exists(mount_point) and os.listdir(mount_point):
            raise RuntimeError("MOUNT_CONFLICT")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            binary = pool.submit(_prepare_binary)
            timings["fuseMethod"] = _prepare_fuse()
            exe, timings["rcloneSource"], timings["rcloneDownloadMs"], timings["rcloneExtractMs"] = binary.result()
        created = not os.path.exists(mount_point)
        os.makedirs(mount_point, exist_ok=True)
        ready = time.monotonic()
        timings["prepMs"] = int((ready-start)*1000)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        secret = secrets.token_urlsafe(32)
        state = {"port": port, "binding": binding,
                 "auth": base64.b64encode(("deck:" + secret).encode()).decode()}
        proc = None
        _private_file(config, ini)
        try:
            _private_file(state_file, json.dumps(state))
            cmd = [exe, "mount", "colabdeck_drive:", mount_point, "--config", config,
                   "--rc", "--rc-addr", "127.0.0.1:%d" % port,
                   "--vfs-cache-mode", "full", "--vfs-cache-max-size", "10G",
                   "--vfs-write-back", "1s", "--dir-cache-time", "60s", "--poll-interval", "15s",
                   "--cache-dir", "/tmp/colabdeck-vfs-" + hashlib.sha256(binding.encode()).hexdigest()[:24]]
            timings["attempts"] = 1
            with tempfile.TemporaryFile() as log:
                proc = subprocess.Popen(cmd, env=dict(os.environ, RCLONE_RC_USER="deck", RCLONE_RC_PASS=secret),
                      stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
                while time.monotonic() - ready < 18:
                    if proc.poll() is not None:
                        log.seek(0)
                        raise RuntimeError("INVALID_GRANT" if b"invalid_grant" in log.read() else "RCLONE_START_FAILED")
                    if _mounted_at(mount_point):
                        _stats(state)
                        break
                    time.sleep(0.15)
                else:
                    raise RuntimeError("RCLONE_TIMEOUT")
        except Exception:
            if not _mounted_at(mount_point):
                if proc and proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=4)
                if not _mounted_at(mount_point):
                    for p in [config, state_file]:
                        if os.path.isfile(p):
                            os.unlink(p)
                    if created and not os.listdir(mount_point):
                        os.rmdir(mount_point)
            raise
        timings["mountMs"] = int((time.monotonic()-ready)*1000)
        method = "rclone"
    before_ws = time.monotonic()
    if not _colabdeck_setup_workspace():
        raise RuntimeError("WORKSPACE_FAILED")
    timings["workspaceMs"] = int((time.monotonic()-before_ws)*1000)
    timings["totalMs"] = int((time.monotonic()-start)*1000)
    return {"ok": True, "method": method, "timingsMs": timings}

def _run_mount(encoded, binding):
    try:
        return _mount(base64.b64decode(encoded).decode("utf-8"), binding)
    except Exception as err:
        # Never forward command output, config contents or tracebacks to clients.
        known = ("RCLONE_DOWNLOAD_FAILED", "FUSE_UNAVAILABLE", "INVALID_GRANT", "RCLONE_TIMEOUT",
                 "MOUNT_CONFLICT", "UNCONFIRMED_MOUNT", "RCLONE_START_FAILED")
        code = str(err) if str(err) in known else "RCLONE_MOUNT_FAILED"
        blocked = bool(_mounted_at(mount_point) or _mounted_at(drive_parent) or os.path.lexists(state_file)
                       or code in ("MOUNT_CONFLICT", "UNCONFIRMED_MOUNT"))
        if blocked and "Workspace conflict" in str(err):
            code = "WORKSPACE_CONFLICT"
        return {"ok": False, "code": code, "blocked": blocked}
`;

export function mountScript(ini: string, binding: string): string {
  const encoded = Buffer.from(ini, 'utf8').toString('base64');
  return WORKSPACE_PY + RCLONE_COMMON + RCLONE_MOUNT +
    `\nprint("__COLABDECK_RCLONE_MOUNT__:" + json.dumps(_run_mount("${encoded}", ${JSON.stringify(binding)})))`;
}

export const RCLONE_FLUSH = String.raw`
def _wait_for_drain(state, timeout=155):
    end = time.monotonic() + timeout
    stable = 0
    while time.monotonic() < end:
        stats = _stats(state)
        disk = stats.get("diskCache", {})
        if disk.get("erroredFiles") or disk.get("outOfSpace"):
            raise RuntimeError("Drive upload failed or cache full")
        stable = stable + 1 if _vfs_drained(stats) else 0
        if stable >= 3:
            return
        time.sleep(1)
    raise RuntimeError("Drive uploads not confirmed")

def _flush_managed_mount(rclone_only):
    kind = _mounted_at(mount_point)
    if kind or os.path.lexists(state_file) or os.path.lexists(config):
        if not kind or 'rclone' not in kind or not os.path.isfile(state_file):
            raise RuntimeError("Drive mount ownership could not be confirmed")
        # Leave the VM and mount intact on timeout, an active writer or a failed upload.
        os.sync()
        _wait_for_drain(_state())
        subprocess.run(["fusermount3", "-u", mount_point], check=True, timeout=10)
        if _mounted_at(mount_point):
            raise RuntimeError("Drive still mounted")
        for name in (config, state_file):
            if os.path.isfile(name):
                os.unlink(name)
    elif not rclone_only:
        from google.colab import drive
        drive.flush_and_unmount()
    print("COLABDECK_DRIVE_FLUSHED")
`;
