import { ColabApiError } from '../colab/errors.js';

// Public installed-app client also distributed by Google's Colab CLI (not a user credential):
// https://github.com/googlecolab/google-colab-cli/blob/7370b25f953a3f9a29f925a85607359f2f05d749/src/colab_cli/oauth_config.json
export const BUNDLED_COLAB_OAUTH_CLIENT = {
  clientId: '764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com',
  clientSecret: 'd-FL95Q19q7MQmFpd7hHD0Ty',
} as const;

export interface ColabOAuthClient {
  clientId: string;
  clientSecret: string;
  source: 'bundled' | 'custom';
}

export function resolveColabOAuthClient(secrets: {
  colabClientId?: string;
  colabClientSecret?: string;
}): ColabOAuthClient {
  const clientId = secrets.colabClientId?.trim() ?? '';
  const clientSecret = secrets.colabClientSecret?.trim() ?? '';
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    throw new ColabApiError(
      'VALIDATION_ERROR',
      'Set both Google Colab OAuth Client ID and Client Secret, or leave both blank to use the bundled client.',
      400,
    );
  }
  if (clientId && clientSecret) {
    return { clientId, clientSecret, source: 'custom' };
  }
  return { ...BUNDLED_COLAB_OAUTH_CLIENT, source: 'bundled' };
}
