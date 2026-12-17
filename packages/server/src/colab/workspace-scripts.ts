// Kept as Python because these filesystem operations execute inside Colab.
export const WORKSPACE_PY = String.raw`
import os, stat, hashlib, shutil, tempfile, uuid, json, glob

def _cd_assert_closed_for_writing(p):
    for fd in glob.glob('/proc/[0-9]*/fd/[0-9]*'):
        try:
            if not os.path.samefile(fd,p): continue
            info=fd.replace('/fd/','/fdinfo/')
            with open(info,encoding='utf-8') as f:
                flags=next((line.split()[1] for line in f if line.startswith('flags:')), '0')
            if int(flags,8) & os.O_ACCMODE in (os.O_WRONLY,os.O_RDWR):
                raise RuntimeError('File is open for writing: ' + p)
        except (FileNotFoundError,ProcessLookupError):
            continue
        except PermissionError:
            # Processes outside this user's visibility are covered by the
            # explicit commit-marker and repeated content-hash checks.
            continue

def _cd_hash(p):
    _cd_assert_closed_for_writing(p)
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os,'O_NONBLOCK',0)
    fd = os.open(p, flags)
    with os.fdopen(fd, 'rb') as f:
        before = os.fstat(f.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise RuntimeError('Expected regular file: ' + p)
        h = hashlib.sha256()
        for b in iter(lambda: f.read(1024 * 1024), b''):
            h.update(b)
        after = os.fstat(f.fileno())
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise RuntimeError('File is still changing: ' + p)
        _cd_assert_closed_for_writing(p)
        return h.hexdigest()

def _cd_no_links(p):
    p = os.path.abspath(p)
    current = p
    while True:
        if os.path.islink(current) or getattr(os.path, 'isjunction', lambda p: False)(current):
            raise RuntimeError('Symlink is not allowed: ' + current)
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent

def _cd_drive_mount(root, mounts):
    # DriveFS mounts the parent, while rclone mounts MyDrive itself.
    return any((root == m or root.startswith(m.rstrip('/') + '/')) and
               m in ('/content/drive', root) and typ.startswith('fuse')
               for m, typ in mounts)

def _cd_drive_probe():
    roots = ['/content/drive/MyDrive', '/content/drive/My Drive']
    root = next((r for r in roots if os.path.isdir(r)), None)
    if not root:
        raise RuntimeError('Drive is not mounted')
    mounts = []
    with open('/proc/mounts', encoding='utf-8') as f:
        for line in f:
            fields = line.split()
            if len(fields) > 2:
                mounts.append((fields[1].replace('\\040', ' '), fields[2]))
    if not _cd_drive_mount(root, mounts):
        raise RuntimeError('DriveFS mount is missing')
    fd, name = tempfile.mkstemp(prefix='.colabdeck-probe-', dir=root)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(b'colabdeck-write-probe')
            f.flush()
            os.fsync(f.fileno())
        with open(name, 'rb') as f:
            if f.read() != b'colabdeck-write-probe':
                raise RuntimeError('Drive read/write verification failed')
    finally:
        os.unlink(name)
    return root

def _colabdeck_setup_workspace(source='/content/workspace', target=None):
    if target is None:
        target = os.path.join(_cd_drive_probe(), 'ColabDeck', 'workspace')
    _cd_no_links(target)
    os.makedirs(target, exist_ok=True)
    if os.path.islink(source):
        if os.path.realpath(source) != os.path.realpath(target):
            raise RuntimeError('Workspace points to a different directory; preserved: ' + source)
        return True
    _cd_no_links(source)
    if os.path.lexists(source) and not os.path.isdir(source):
        raise RuntimeError('Workspace is not a directory')
    manifest = []
    if os.path.isdir(source):
        for parent, dirs, files in os.walk(source, followlinks=False):
            for name in dirs + files:
                _cd_no_links(os.path.join(parent, name))
            relative = os.path.relpath(parent, source)
            dst_dir = target if relative == '.' else os.path.join(target, relative)
            _cd_no_links(dst_dir)
            os.makedirs(dst_dir, exist_ok=True)
            for name in files:
                src, dst = os.path.join(parent, name), os.path.join(dst_dir, name)
                digest = _cd_hash(src)
                _cd_no_links(dst)
                if os.path.lexists(dst):
                    if not os.path.isfile(dst) or _cd_hash(dst) != digest:
                        raise RuntimeError('Workspace conflict; both copies preserved: ' + dst)
                else:
                    # Exclusive create avoids clobbering a concurrent writer.
                    with open(src, 'rb') as reader, open(dst, 'xb') as writer:
                        shutil.copyfileobj(reader, writer, 1024 * 1024)
                        writer.flush()
                        os.fsync(writer.fileno())
                if _cd_hash(dst) != digest:
                    raise RuntimeError('Migration hash mismatch; original preserved: ' + src)
                manifest.append((src, dst, digest))
        for src, dst, digest in manifest:
            if _cd_hash(src) != digest or _cd_hash(dst) != digest:
                raise RuntimeError('Workspace changed during migration; original preserved')
        # Retain a complete local backup. Never recursively delete user data.
        backup = source + '.colabdeck-backup-' + uuid.uuid4().hex
        os.rename(source, backup)
        try:
            os.symlink(target, source, target_is_directory=True)
        except Exception:
            os.rename(backup, source)
            raise
    else:
        os.symlink(target, source, target_is_directory=True)
    return os.path.realpath(source) == os.path.realpath(target)
`;
