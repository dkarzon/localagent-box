import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sendWebhookWithRetry, WebhookUrlError, type WebhookSender } from './webhook';

type Step = number | Error;

function fakeSender(steps: Step[]) {
  let calls = 0;
  const sender: WebhookSender = {
    sendWebhook: async () => {
      const step = steps[Math.min(calls, steps.length - 1)];
      calls += 1;
      if (step instanceof Error) {
        throw step;
      }
      return { statusCode: step, headers: {} };
    },
  };
  return { sender, calls: () => calls };
}

function harness() {
  const sleeps: number[] = [];
  const warnings: Array<Record<string, unknown>> = [];
  return {
    sleeps,
    warnings,
    options: {
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      logger: {
        warn: (obj: Record<string, unknown>) => {
          warnings.push(obj);
        },
      } as never,
    },
  };
}

describe('sendWebhookWithRetry', () => {
  it('retries 5xx with exponential backoff until it succeeds', async () => {
    const { sender, calls } = fakeSender([500, 500, 200]);
    const h = harness();
    const response = await sendWebhookWithRetry(sender, 'https://hooks.test', {}, h.options);
    assert.equal(calls(), 3);
    assert.equal(response?.statusCode, 200);
    assert.deepEqual(h.sleeps, [1000, 2000]);
    assert.equal(h.warnings.length, 0);
  });

  it('does not retry a 400', async () => {
    const { sender, calls } = fakeSender([400]);
    const h = harness();
    const response = await sendWebhookWithRetry(sender, 'https://hooks.test', {}, h.options);
    assert.equal(calls(), 1);
    assert.equal(response?.statusCode, 400);
    assert.equal(h.warnings[0].statusCode, 400);
  });

  it('retries 429', async () => {
    const { sender, calls } = fakeSender([429, 204]);
    const h = harness();
    await sendWebhookWithRetry(sender, 'https://hooks.test', {}, h.options);
    assert.equal(calls(), 2);
  });

  it('logs webhook.failed after three timeouts', async () => {
    const { sender, calls } = fakeSender([new Error('Webhook timeout')]);
    const h = harness();
    const response = await sendWebhookWithRetry(sender, 'https://hooks.test', {}, h.options);
    assert.equal(calls(), 3);
    assert.equal(response, undefined);
    assert.equal(h.warnings.length, 1);
    assert.deepEqual(h.warnings[0], {
      event: 'webhook.failed',
      url: 'https://hooks.test',
      attempts: 3,
      error: 'Webhook timeout',
    });
  });

  it('logs the status after retryable statuses run out', async () => {
    const { sender, calls } = fakeSender([503]);
    const h = harness();
    await sendWebhookWithRetry(sender, 'https://hooks.test', {}, h.options);
    assert.equal(calls(), 3);
    assert.equal(h.warnings[0].statusCode, 503);
  });

  it('does not retry an unusable URL', async () => {
    const { sender, calls } = fakeSender([new WebhookUrlError('Invalid webhook URL')]);
    const h = harness();
    await sendWebhookWithRetry(sender, 'not a url', {}, h.options);
    assert.equal(calls(), 1);
    assert.equal(h.warnings[0].attempts, 1);
  });
});
