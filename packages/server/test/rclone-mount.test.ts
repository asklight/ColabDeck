import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { mountScript, RCLONE_COMMON, RCLONE_MOUNT, RCLONE_FLUSH } from '../src/colab/rclone-mount.js';

describe('rclone mount helper', () => {
  it('only detaches after three clean polls and blocks uncertain or failed writes', () => {
    execFileSync('python', ['-'], {input: RCLONE_COMMON + RCLONE_FLUSH + `
from unittest.mock import Mock
time.sleep = Mock()
clean = dict(uploadsQueued=0, uploadsInProgress=0, erroredFiles=0, outOfSpace=False)
assert not _vfs_drained({})
for key in clean:
    assert not _vfs_drained({'diskCache': dict(clean, **{key: 1})})
_stats = Mock(side_effect=[{'diskCache': dict(clean, uploadsQueued=n)} for n in [1,0,1,0,0,0]])
_wait_for_drain({})
assert _stats.call_count == 6
_stats = Mock(return_value={'diskCache': dict(clean, erroredFiles=1)})
try:
    _wait_for_drain({})
    assert False
except RuntimeError as e:
    assert "upload failed" in str(e)
try:
    _wait_for_drain({}, 0)
    assert False
except RuntimeError as e:
    assert "not confirmed" in str(e)
`});
  });
  it('compiles the generated helper and classifies clean fallback vs unsafe mounts', () => {
    const script = mountScript('fixture-token', 'binding');
    expect(script).not.toContain('fixture-token');
    execFileSync('python', ['-c', 'import sys; compile(sys.stdin.read(), "mount", "exec")'], {input: script});
    execFileSync('python', ['-'], {input: RCLONE_COMMON + RCLONE_MOUNT + `
from unittest.mock import patch
with patch('os.path.lexists', return_value=False), patch('os.path.exists', return_value=False):
    _mounted_at = lambda path: None
    result = _run_mount('', 'a')
    assert result == {'ok':False,'code':'FUSE_UNAVAILABLE','blocked':False}, result
    _mounted_at = lambda path: 'fuse.rclone'
    assert _run_mount('', 'a')['blocked']
`});
  });
});
