import type { ServerEnv } from '../config/env';
import type { AppConfig } from '../types';
import { DEFAULT_API_TOKEN } from './auth-constants';
import { registerSecret } from './redact';

/**
 * Register the credentials this process knows about so `redactText` masks
 * their exact values. Called at server and worker start; installation tokens
 * are registered as they are issued (`githubApp.getInstallationToken`).
 */
export function registerAppSecrets(
  env: Pick<ServerEnv, 'apiToken' | 'ollamaCloudApiKey' | 'openaiCompatibleApiKey'>,
  config: Partial<Pick<AppConfig, 'ollamaCloudApiKey' | 'openaiCompatibleApiKey' | 'githubAppPrivateKey'>>,
): void {
  if (env.apiToken !== DEFAULT_API_TOKEN) {
    registerSecret(env.apiToken);
  }
  for (const value of [
    env.ollamaCloudApiKey,
    env.openaiCompatibleApiKey,
    config.ollamaCloudApiKey,
    config.openaiCompatibleApiKey,
    config.githubAppPrivateKey,
  ]) {
    registerSecret(value);
  }
}
