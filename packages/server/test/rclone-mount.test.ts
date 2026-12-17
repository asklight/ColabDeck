import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { mountScript, RCLONE_COMMON, RCLONE_MOUNT } from '../src/colab/rclone-mount.js';

describe('rclone mount helper', () => {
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
