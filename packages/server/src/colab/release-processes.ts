/** Process display names (notably "tmux: client") are not executable identities. */
export const RELEASE_PROCESS_PROBE_PY = String.raw`
import os, json, psutil
me=psutil.Process()
ignored={me.pid}|{p.pid for p in me.parents()}
passive={prefix+name for prefix in ('/bin/','/usr/bin/','/usr/sbin/') for name in ('bash','sh','zsh','fish','tmux','sshd','login')}
active=[]
for p in psutil.process_iter(['pid','name']):
    try:
        if p.pid not in ignored and p.terminal() and p.exe() not in passive:
            active.append({'pid':p.pid,'name':p.info['name']})
    except (psutil.NoSuchProcess,psutil.AccessDenied):pass
print(json.dumps(active))
`;
