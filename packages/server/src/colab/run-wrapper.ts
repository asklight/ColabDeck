/** Remote supervisor enforces the compute deadline even if the desktop goes offline. */
export function runWrapper(input: {
  status: string; cwd: string; command: string | string[]; runId: string;
  environment: Record<string, string>; timeoutSeconds: number;
}): string {
  return `import os, subprocess, json, signal
status=${JSON.stringify(input.status)}
os.environ.update(json.loads(${JSON.stringify(JSON.stringify(input.environment))}))
os.makedirs(os.path.dirname(status),exist_ok=True)
def save(value):
    tmp=status+'.tmp'
    with open(tmp,'w',encoding='utf-8') as f:
        json.dump(value,f);f.flush();os.fsync(f.fileno())
    os.replace(tmp,status)
def stop_child():
    if os.name=='posix':
        try:os.killpg(child.pid,signal.SIGTERM)
        except ProcessLookupError:pass
    elif child.poll() is None:child.terminate()
    try:child.wait(timeout=10)
    except subprocess.TimeoutExpired:
        if os.name=='posix':
            try:os.killpg(child.pid,signal.SIGKILL)
            except ProcessLookupError:pass
        else:child.kill()
        child.wait(timeout=10)
requested=False
def stopped(signum,frame):
    global requested
    requested=True
    stop_child()
with open(os.path.dirname(status)+'/stdout.log','ab',buffering=0) as out, open(os.path.dirname(status)+'/stderr.log','ab',buffering=0) as err:
    child=subprocess.Popen(${JSON.stringify(input.command)},shell=${typeof input.command === 'string' ? 'True' : 'False'},cwd=${JSON.stringify(input.cwd)},stdout=out,stderr=err,start_new_session=True)
    signal.signal(signal.SIGTERM,stopped)
    base={'schema':'colabdeck-run-status-v1','runId':${JSON.stringify(input.runId)},'pid':os.getpid(),'childPid':child.pid}
    save(dict(base,state='running'))
    reason=None
    try:code=child.wait(timeout=${input.timeoutSeconds})
    except subprocess.TimeoutExpired:
        stop_child();code=124;reason='Remote compute deadline exceeded'
    if requested:code=143;reason='Task explicitly stopped'
    save(dict(base,state='completed' if code==0 else 'failed',exitCode=code,reason=reason))
`;
}
