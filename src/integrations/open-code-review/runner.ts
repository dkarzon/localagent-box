import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { parseNonNegativeInt, parsePositiveInt } from '../../lib/parse';
import {
  isProviderConfigured,
  resolveReviewProvider,
  resolveProviderHost,
  stripProviderModelPrefix,
} from '../../lib/llm-provider';
import { normalizeOpenCodeBaseUrl } from '../../services/opencode-config';
import type { AppConfig, SpawnFn } from '../../types';
import type { OcrReviewEnvelope } from './types';

/** Per-file OCR review deadline in minutes. OCR's own default is 10. `0` disables. */
export const DEFAULT_OCR_FILE_TIMEOUT_MINUTES = 30;

/** Per-request LLM HTTP timeout in seconds. OCR's own default is 300. */
export const DEFAULT_OCR_LLM_TIMEOUT_SECONDS = 600;

/** Max file groups reviewed in parallel. OCR's own default is 8. */
export const DEFAULT_OCR_REVIEW_CONCURRENCY = 8;

export interface OcrConfig {
  llm: {
    url: string;
    auth_token: string;
    model: string;
    use_anthropic: boolean;
  };
}

export function getOcrConfigPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.ocr', 'config.json');
}

export function getOcrBinary(): string {
  return process.env.OCR_BIN || 'ocr';
}

/** Per-file `--timeout` in minutes. Override with `OCR_REVIEW_TIMEOUT` (`0` disables). */
export function getOcrFileTimeoutMinutes(): number {
  return parseNonNegativeInt(process.env.OCR_REVIEW_TIMEOUT, DEFAULT_OCR_FILE_TIMEOUT_MINUTES);
}

/** Per-request HTTP timeout in seconds. Override with `OCR_LLM_TIMEOUT`. */
export function getOcrLlmTimeoutSeconds(): number {
  return parsePositiveInt(process.env.OCR_LLM_TIMEOUT, DEFAULT_OCR_LLM_TIMEOUT_SECONDS);
}

/** Max parallel file groups. Override with `OCR_REVIEW_CONCURRENCY`. */
export function getOcrReviewConcurrency(): number {
  return parsePositiveInt(process.env.OCR_REVIEW_CONCURRENCY, DEFAULT_OCR_REVIEW_CONCURRENCY);
}

export function buildOcrLlmSettings(config: AppConfig): OcrConfig['llm'] {
  const providerId = resolveReviewProvider(config);
  if (!isProviderConfigured(config, providerId)) {
    throw new Error(
      `OCR provider "${providerId}" is not configured — set credentials on Settings → Models`,
    );
  }

  const host = resolveProviderHost(config, providerId);
  const effectiveModel = stripProviderModelPrefix(
    config.reviewModel || config.opencodeModel || 'llama3.2',
  );
  const baseUrl = normalizeOpenCodeBaseUrl(host.baseUrl);
  // Local Ollama ignores the token, but OCR requires a non-empty one.
  const authToken = host.apiKey || (providerId === 'ollama-cloud' ? '' : 'ollama');

  return {
    url: `${baseUrl}/chat/completions`,
    auth_token: authToken,
    model: effectiveModel,
    use_anthropic: false,
  };
}

/** OCR review ignores OCR_CONFIG_PATH; it resolves LLM settings from OCR_LLM_* env vars. */
export function buildOcrLlmEnv(config: AppConfig): NodeJS.ProcessEnv {
  const llm = buildOcrLlmSettings(config);
  return {
    OCR_LLM_URL: llm.url,
    OCR_LLM_TOKEN: llm.auth_token,
    OCR_LLM_MODEL: llm.model,
    OCR_LLM_TIMEOUT: String(getOcrLlmTimeoutSeconds()),
    OCR_USE_ANTHROPIC: 'false',
  };
}

export function writeOcrConfig(config: AppConfig, workspaceDir: string): void {
  const ocrCfg: OcrConfig = {
    llm: buildOcrLlmSettings(config),
  };

  const ocrDir = path.join(workspaceDir, '.ocr');
  fs.mkdirSync(ocrDir, { recursive: true });
  excludeOcrDirFromGit(workspaceDir);
  fs.writeFileSync(getOcrConfigPath(workspaceDir), JSON.stringify(ocrCfg, null, 2), 'utf8');
}

/** `.ocr/` holds the provider token; keep it out of `git add -A` even if cleanup is missed. */
function excludeOcrDirFromGit(workspaceDir: string): void {
  const infoDir = path.join(workspaceDir, '.git', 'info');
  if (!fs.existsSync(path.join(workspaceDir, '.git'))) {
    return;
  }
  const excludePath = path.join(infoDir, 'exclude');
  let existing = '';
  try {
    existing = fs.readFileSync(excludePath, 'utf8');
  } catch {
    existing = '';
  }
  if (existing.split(/\r?\n/).includes('.ocr/')) {
    return;
  }
  fs.mkdirSync(infoDir, { recursive: true });
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(excludePath, `${prefix}.ocr/\n`, 'utf8');
}

/** Removes the workspace OCR config (it contains the provider token). Never throws. */
export function removeOcrConfig(workspaceDir: string): void {
  try {
    fs.rmSync(getOcrConfigPath(workspaceDir), { force: true });
  } catch {
    // best effort
  }
}

export type OcrReviewResult = OcrReviewEnvelope;

function isOcrReviewEnvelope(value: unknown): value is OcrReviewEnvelope {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as OcrReviewEnvelope;
  return (
    typeof candidate.status === 'string' ||
    typeof candidate.message === 'string' ||
    Array.isArray(candidate.comments) ||
    Array.isArray(candidate.issues) ||
    typeof candidate.summary === 'string' ||
    (typeof candidate.summary === 'object' && candidate.summary !== null)
  );
}

export function parseOcrJsonStdout(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }

  for (const line of trimmed.split('\n').reverse()) {
    const candidate = line.trim();
    if (!candidate) continue;
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === 'object') {
        return obj as Record<string, unknown>;
      }
    } catch {}
  }

  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object') {
      return obj as Record<string, unknown>;
    }
  } catch {}

  return null;
}

export function runOcrSessionShow(options: {
  workspaceDir: string;
  sessionId: string;
  spawnFn?: SpawnFn;
}): Promise<Record<string, unknown> | null> {
  const ocrBin = getOcrBinary();
  const args = [
    'session',
    'show',
    '--json',
    '--repo',
    options.workspaceDir,
    options.sessionId,
  ];

  return new Promise((resolve, reject) => {
    const proc = (options.spawnFn || spawn)(ocrBin, args, {
      cwd: options.workspaceDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      reject(new Error(`OCR session show spawn error: ${err.message}`));
    });

    proc.on('close', (code, signal) => {
      if (signal || code !== 0) {
        reject(new Error(stderr.trim() || `ocr session show exited with code=${code} signal=${signal}`));
        return;
      }

      resolve(parseOcrJsonStdout(stdout));
    });
  });
}

export function getOcrBackgroundPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.ocr', 'review-background.md');
}

export function runOcrReview(options: {
  config: AppConfig;
  workspaceDir: string;
  baseBranch: string;
  headBranch: string;
  background?: string;
  /** Gitignore-style patterns passed to `--exclude`. */
  exclude?: string[];
  /** OCR `--effort` preset. */
  effort?: string;
  spawnFn?: SpawnFn;
}): Promise<OcrReviewResult> {
  const ocrBin = getOcrBinary();
  const fileTimeoutMinutes = getOcrFileTimeoutMinutes();
  const reviewConcurrency = getOcrReviewConcurrency();
  const args = [
    'review',
    '--repo', options.workspaceDir,
    '--from', options.baseBranch,
    '--to', options.headBranch,
    '--format', 'json',
    '--audience', 'agent',
    '--timeout', String(fileTimeoutMinutes),
    '--concurrency', String(reviewConcurrency),
  ];

  if (options.background) {
    // A file keeps a long background (rules, risk areas, parent transcript)
    // off the command line.
    const backgroundPath = getOcrBackgroundPath(options.workspaceDir);
    fs.mkdirSync(path.dirname(backgroundPath), { recursive: true });
    fs.writeFileSync(backgroundPath, options.background, 'utf8');
    args.push('--background-file', backgroundPath);
  }
  if (options.exclude && options.exclude.length > 0) {
    args.push('--exclude', options.exclude.join(','));
  }
  if (options.effort) {
    args.push('--effort', options.effort);
  }

  const ocrLlmEnv = buildOcrLlmEnv(options.config);

  return new Promise((resolve, reject) => {
    const proc = (options.spawnFn || spawn)(ocrBin, args, {
      cwd: options.workspaceDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...ocrLlmEnv,
      },
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      reject(new Error(`OCR spawn error: ${err.message}`));
    });

    proc.on('close', (code, signal) => {
      if (signal || code !== 0) {
        const message = stderr.trim() || `ocr exited with code=${code} signal=${signal}`;
        reject(new Error(message));
        return;
      }
      try {
        let parsed: OcrReviewResult | undefined;
        const envelope = parseOcrJsonStdout(stdout);
        if (envelope && isOcrReviewEnvelope(envelope)) {
          parsed = envelope;
        }

        if (parsed) {
          resolve(parsed);
        } else {
          // If no JSON, treat stdout as plain summary
          resolve({ message: stdout.trim() || 'OCR completed with no structured output' });
        }
      } catch (err) {
        reject(new Error(`Failed to parse OCR output: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  });
}
