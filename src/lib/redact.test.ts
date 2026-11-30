import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { clearRegisteredSecrets, redactDeep, redactText, registerSecret } from './redact';

afterEach(() => clearRegisteredSecrets());

const cases: Array<{ name: string; positive: [string, string]; negative: string }> = [
  {
    name: 'GitHub tokens',
    positive: ['token ghs_abcdefghijklmnopqrstuv1234 here', 'token *** here'],
    negative: 'ghs_short1234',
  },
  {
    name: 'GitHub PAT',
    positive: ['github_pat_11ABCDEFG0123456789_abcdefXYZ', '***'],
    negative: 'github_pat_short',
  },
  {
    name: 'token URL',
    positive: [
      'https://x-access-token:ghs_abc@github.com/o/n.git',
      'https://x-access-token:***@github.com/o/n.git',
    ],
    negative: 'x-access-token: is the user name',
  },
  {
    name: 'basic auth header',
    positive: [
      'http.https://github.com/.extraheader=AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46Z2hzX2FiYw==',
      'http.https://github.com/.extraheader=AUTHORIZATION: basic ***',
    ],
    negative: 'AUTHORIZATION: bearer is not basic',
  },
  {
    name: 'Bearer',
    positive: ['Authorization: Bearer abcdefghijklmnop.qrs', 'Authorization: Bearer ***'],
    negative: 'Bearer short',
  },
  {
    name: 'provider keys',
    positive: ['key=sk-ant-abcdefghijklmnopqrstu', 'key=***'],
    negative: 'run the disk-cleanup-scheduled-task-runner',
  },
  {
    name: 'Ollama-style keys',
    positive: ['0123456789abcdef0123456789abcdef.AbCdEfGhIjKlMnOpQr', '***'],
    negative: 'commit 0123456789abcdef0123456789abcdef0123.txt',
  },
  {
    name: 'JWT',
    positive: ['jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2Q done', 'jwt *** done'],
    negative: 'eyJshort.abc.def',
  },
  {
    name: 'PEM private keys',
    positive: [
      'a -----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY----- b',
      'a *** b',
    ],
    negative: '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----',
  },
  {
    name: 'DB URLs',
    positive: [
      'DATABASE_URL=postgres://app:s3cret@db:5432/app',
      'DATABASE_URL=postgres://app:***@db:5432/app',
    ],
    negative: 'postgres://db:5432/app',
  },
];

describe('redactText', () => {
  for (const { name, positive, negative } of cases) {
    it(`masks ${name}`, () => {
      assert.equal(redactText(positive[0]), positive[1]);
    });
    it(`leaves a near-miss for ${name} alone`, () => {
      assert.equal(redactText(negative), negative);
    });
  }

  it('masks a registered secret and ignores short values', () => {
    registerSecret('my-api-token-value');
    registerSecret('short');
    assert.equal(redactText('auth my-api-token-value ok short'), 'auth *** ok short');
  });

  it('masks the longer of two overlapping registered secrets whole', () => {
    registerSecret('abcdefgh');
    registerSecret('abcdefgh-ijkl');
    assert.equal(redactText('x abcdefgh-ijkl y'), 'x *** y');
  });
});

describe('redactDeep', () => {
  it('redacts strings in nested objects and arrays without mutating the input', () => {
    const input = {
      n: 1,
      text: 'ghs_abcdefghijklmnopqrstuv1234',
      list: ['ok', { inner: 'Bearer abcdefghijklmnopqrs' }],
      nil: null,
    };
    const out = redactDeep(input);
    assert.deepEqual(out, {
      n: 1,
      text: '***',
      list: ['ok', { inner: 'Bearer ***' }],
      nil: null,
    });
    assert.equal(input.text, 'ghs_abcdefghijklmnopqrstuv1234');
  });
});
