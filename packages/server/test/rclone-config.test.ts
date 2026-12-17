import { describe, it, expect } from 'vitest';
import { ColabApiError } from '../src/colab/errors.js';
import { buildRcloneIniFromOAuth, parseRcloneDriveInput } from '../src/colab/rclone-config.js';

describe('rclone Drive auto-mount config, credential manager & fallback', () => {
  it('parses rclone authorize output, raw token JSON, multi-section rclone.conf, and builds OAuth INI', () => {
    const authPaste = `2026/12/17 15:00:00 NOTICE: Make sure your Redirect URL is set
Paste the following into your remote machine --->
{"access_token":"ya29.test-access","token_type":"Bearer","refresh_token":"1//0g-test-refresh","expiry":"2026-12-17T16:00:00Z"}
<---End paste`;
    const fromPaste = parseRcloneDriveInput({ configText: authPaste });
    expect(fromPaste.tokenJson).toContain('1//0g-test-refresh');
    expect(fromPaste.rcloneSectionIni).toContain('[colabdeck_drive]');
    expect(fromPaste.rcloneSectionIni).toContain('type = drive');
    expect(fromPaste.hasCustomClient).toBe(false);

    expect(() =>
      parseRcloneDriveInput({
        configText: JSON.stringify({ access_token: 'only-access-no-refresh' }),
      }),
    ).toThrow(ColabApiError);

    const multiIni = `
[s3_backup]
type = s3
access_key_id = abc

[my_gdrive]
type = drive
scope = drive
client_id = custom-cid
client_secret = custom-secret
root_folder_id = folder-123
token = {"access_token":"a","refresh_token":"r1"}
unknown_extra = ignored

[other_drive]
type = drive
token = {"access_token":"b","refresh_token":"r2"}
`;
    const selectedSpecific = parseRcloneDriveInput({
      configText: multiIni,
      remoteName: 'other_drive',
    });
    expect(selectedSpecific.remoteName).toBe('other_drive');
    expect(selectedSpecific.tokenJson).toContain('"r2"');
    expect(selectedSpecific.rcloneSectionIni).toContain('[colabdeck_drive]');

    const firstDrive = parseRcloneDriveInput({ configText: multiIni });
    expect(firstDrive.remoteName).toBe('my_gdrive');
    expect(firstDrive.hasCustomClient).toBe(true);
    expect(firstDrive.rootFolderId).toBe('folder-123');
    expect(firstDrive.rcloneSectionIni).not.toContain('unknown_extra');

    expect(() =>
      parseRcloneDriveInput({ configText: multiIni, remoteName: 's3_backup' }),
    ).toThrow(ColabApiError);

    const built = buildRcloneIniFromOAuth({
      clientId: 'cid-1',
      clientSecret: 'csec-1',
      accessToken: 'acc-1',
      refreshToken: 'ref-1',
      expiryDate: Date.parse('2026-12-17T18:00:00.000Z'),
    });
    expect(built.rcloneSectionIni).toContain('client_id = cid-1');
    expect(built.rcloneSectionIni).toContain('client_secret = csec-1');
    expect(built.tokenJson).toContain('"expiry":"2026-12-17T18:00:00.000Z"');
  });
});
