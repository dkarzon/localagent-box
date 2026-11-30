import http from 'http';
import https from 'https';
import type { IncomingHttpHeaders } from 'http';
import type { Logger } from 'pino';
import { getLogger } from './logger';

export interface WebhookResponse {
  statusCode?: number;
  headers: IncomingHttpHeaders;
}

/** The URL itself is unusable; retrying cannot help. */
export class WebhookUrlError extends Error {}

export interface WebhookOptions {
  headers?: Record<string, string>;
  timeout?: number;
}

export interface WebhookSender {
  sendWebhook: (url: string, data: unknown, options?: WebhookOptions) => Promise<WebhookResponse | undefined>;
}

export function createWebhookSender(deps: {
  http?: typeof http;
  https?: typeof https;
} = {}): WebhookSender {
  const httpImpl = deps.http || http;
  const httpsImpl = deps.https || https;

  function sendWebhook(
    url: string,
    data: unknown,
    options: WebhookOptions = {},
  ): Promise<WebhookResponse | undefined> {
    return new Promise((resolve, reject) => {
      const trimmedUrl = typeof url === 'string' ? url.trim() : '';
      if (!trimmedUrl) {
        resolve(undefined);
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(trimmedUrl);
      } catch (_err) {
        reject(new WebhookUrlError('Invalid webhook URL'));
        return;
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        reject(new WebhookUrlError('Webhook URL must use http or https'));
        return;
      }

      const buffer = Buffer.from(JSON.stringify(data));
      const transport = parsed.protocol === 'https:' ? httpsImpl : httpImpl;
      const requestOptions: http.RequestOptions = {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': buffer.length,
          ...options.headers,
        },
        timeout: options.timeout ?? 10000,
      };

      const req = transport.request(requestOptions, (res) => {
        res.on('data', () => {});
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
          });
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Webhook timeout'));
      });
      req.write(buffer);
      req.end();
    });
  }

  return { sendWebhook };
}

export interface WebhookRetryOptions extends WebhookOptions {
  attempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Logger, 'warn'>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 429 and 5xx are worth retrying; any other status is a final answer. */
function isRetryableStatus(statusCode: number | undefined): boolean {
  return statusCode === 429 || (statusCode !== undefined && statusCode >= 500);
}

/**
 * POST with retries on a network error, timeout, 429 or 5xx, waiting
 * `baseDelayMs * 2^(n-1)` between tries. Other 4xx and URL errors are not
 * retried. Never rejects: after the last failure it logs `webhook.failed`
 * and resolves with the last response (or undefined).
 */
export async function sendWebhookWithRetry(
  sender: WebhookSender,
  url: string,
  data: unknown,
  options: WebhookRetryOptions = {},
): Promise<WebhookResponse | undefined> {
  const { attempts = 3, baseDelayMs = 1000, sleep = defaultSleep, logger, ...sendOptions } = options;
  const log = () => logger ?? getLogger();
  let lastResponse: WebhookResponse | undefined;
  let lastError: string | undefined;
  let made = 0;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      await sleep(baseDelayMs * 2 ** (attempt - 2));
    }
    made = attempt;
    try {
      lastResponse = await sender.sendWebhook(url, data, sendOptions);
      lastError = undefined;
      if (!lastResponse || !isRetryableStatus(lastResponse.statusCode)) {
        if (lastResponse?.statusCode !== undefined && lastResponse.statusCode >= 400) {
          log().warn(
            { event: 'webhook.failed', url, attempts: attempt, statusCode: lastResponse.statusCode },
            'Webhook delivery rejected',
          );
        }
        return lastResponse;
      }
    } catch (err) {
      lastResponse = undefined;
      lastError = err instanceof Error ? err.message : String(err);
      if (err instanceof WebhookUrlError) {
        break;
      }
    }
  }

  log().warn(
    {
      event: 'webhook.failed',
      url,
      attempts: made,
      ...(lastError !== undefined ? { error: lastError } : { statusCode: lastResponse?.statusCode }),
    },
    'Webhook delivery failed',
  );
  return lastResponse;
}
