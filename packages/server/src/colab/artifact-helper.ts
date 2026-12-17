/** Explicitly called by a task after it closes and atomically renames artifacts. */
import {WORKSPACE_PY} from './workspace-scripts.js';

export const ARTIFACT_HELPER_PY = WORKSPACE_PY+String.raw`
import os, sys, json, hashlib, tempfile, stat, re

def _artifact_relative(value):
    if not value or '\\' in value or ':' in value or value.startswith('/') or any(p in ('', '.', '..') for p in value.split('/')):
        raise RuntimeError('Unsafe artifact path')
    return value

def _persist_committed_manifest(manifest, root, kind):
    if not re.fullmatch('[a-zA-Z0-9_-]+',manifest['runId']):raise RuntimeError('Unsafe run identity')
    drive_root=_cd_drive_probe()
    root=os.path.abspath(root)
    if os.path.commonpath([root,os.path.abspath(drive_root)])!=os.path.abspath(drive_root):
        raise RuntimeError('Persistence root is outside the verified Drive mount')
    encoded=json.dumps(manifest,separators=(',',':'),ensure_ascii=False).encode('utf-8')
    digest=hashlib.sha256(encoded).hexdigest()
    parent=os.path.join(root,'checkpoints' if kind=='checkpoint' else 'results',manifest['runId'])
    target=os.path.join(parent,digest)
    _cd_no_links(target)
    os.makedirs(target,exist_ok=True)
    for item in manifest['files']:
        _artifact_relative(item['path'])
        src=os.path.join(os.getcwd(),item['path']); dst=os.path.join(target,item['path'])
        _cd_no_links(src);_cd_no_links(dst)
        if _cd_hash(src)!=item['sha256']:raise RuntimeError('Artifact changed before persistence')
        os.makedirs(os.path.dirname(dst),exist_ok=True)
        if not os.path.exists(dst):
            fd,tmp=tempfile.mkstemp(prefix='.persist-',dir=os.path.dirname(dst))
            try:
                with os.fdopen(fd,'wb') as w, open(src,'rb') as r:
                    shutil.copyfileobj(r,w,1024*1024);w.flush();os.fsync(w.fileno())
                if _cd_hash(tmp)!=item['sha256'] or _cd_hash(src)!=item['sha256']:raise RuntimeError('Persistent copy hash mismatch')
                if os.path.exists(dst):
                    if _cd_hash(dst)!=item['sha256']:raise RuntimeError('Immutable artifact conflict')
                else:os.rename(tmp,dst)
            finally:
                if os.path.exists(tmp):os.unlink(tmp)
        if _cd_hash(dst)!=item['sha256']:raise RuntimeError('Persistent artifact identity mismatch')
    commit=os.path.join(target,'commit.json')
    _cd_no_links(commit)
    if os.path.exists(commit):
        with open(commit,encoding='utf-8') as f:
            if json.load(f)!=manifest:raise RuntimeError('Immutable commit conflict')
    else:
        with open(commit,'x',encoding='utf-8') as f:json.dump(manifest,f,ensure_ascii=False);f.flush();os.fsync(f.fileno())
    if kind=='checkpoint':
        pointer=os.path.join(parent,'latest.json');_cd_no_links(pointer)
        fd,tmp=tempfile.mkstemp(prefix='.latest-',dir=parent)
        try:
            with os.fdopen(fd,'w',encoding='utf-8') as f:
                json.dump({'hash':digest,'manifest':manifest},f,ensure_ascii=False);f.flush();os.fsync(f.fileno())
            os.replace(tmp,pointer)
        finally:
            if os.path.exists(tmp):os.unlink(tmp)
    return target

def commit_artifacts(paths, output='.colabdeck/final.json'):
    root=os.getcwd()
    files=[]
    for relative in paths:
        _artifact_relative(relative)
        if re.search(r'(?:^|/)(?:\.env(?:\.|$)|master\.key$|credentials\.json$)',relative,re.I):raise RuntimeError('Credentials cannot be project artifacts')
        file=os.path.join(root,relative)
        _cd_no_links(file)
        before=os.stat(file,follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode): raise RuntimeError('Artifact must be a regular file')
        h=hashlib.sha256()
        with open(file,'rb') as f:
            for block in iter(lambda:f.read(1024*1024),b''):h.update(block)
        after=os.stat(file,follow_symlinks=False)
        if (before.st_size,before.st_mtime_ns)!=(after.st_size,after.st_mtime_ns):raise RuntimeError('Artifact still changing')
        files.append({'path':relative,'size':after.st_size,'sha256':h.hexdigest()})
    if not files or len(set(p['path'] for p in files))!=len(files):raise RuntimeError('Artifact files must be nonempty and unique')
    if sum(p['size'] for p in files)>int(os.environ.get('COLABDECK_MAX_ARTIFACT_BYTES','2147483648')):raise RuntimeError('Artifact size budget exceeded')
    manifest={'schema':'colabdeck-artifacts-v1','runId':os.environ['COLABDECK_RUN_ID'],'sourceManifestHash':os.environ['COLABDECK_INPUT_HASH'],'projectRevision':int(os.environ['COLABDECK_PROJECT_REVISION']),'committed':True,'files':files}
    if os.path.isabs(output) or '\\' in output or '..' in output.split('/'):
        raise RuntimeError('Unsafe manifest path')
    parent=os.path.dirname(output) or '.'
    _cd_no_links(output)
    os.makedirs(parent,exist_ok=True)
    fd,tmp=tempfile.mkstemp(prefix='.commit-',dir=parent)
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as f:
            json.dump(manifest,f);f.flush();os.fsync(f.fileno())
        os.replace(tmp,output)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)
    persistent_root=os.environ.get('COLABDECK_PERSIST_ROOT')
    if persistent_root:
        kind='checkpoint' if output==os.environ.get('COLABDECK_CHECKPOINT_MANIFEST','.colabdeck/checkpoint.json') else 'final'
        _persist_committed_manifest(manifest,persistent_root,kind)
    return manifest

if __name__=='__main__':
    if len(sys.argv)<3:raise SystemExit('Usage: commit_artifacts.py MANIFEST_PATH ARTIFACT...')
    commit_artifacts(sys.argv[2:],sys.argv[1])
`;
