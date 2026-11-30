import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GithubAppService } from './github-app';
import { buildGitAuthArgs, buildPlainCloneUrl, createGitService } from './git-service';

const stubGithubApp: GithubAppService = {
  assertConfigured: () => {},
  getCredentialSummary: () => ({
    configured: false,
    githubAppId: '',
    githubAppInstallationId: '',
    hasPrivateKey: false,
    gitUserConfigured: false,
  }),
  getInstallationToken: async () => '',
  createPullRequest: async () => {
    throw new Error('not implemented');
  },
  fetchRepositoryBranches: async () => [],
  getPullRequest: async () => {
    throw new Error('not implemented');
  },
  findPullRequestByHead: async () => null,
  createCheckRun: async () => {
    throw new Error('not implemented');
  },
  updateCheckRun: async () => {
    throw new Error('not implemented');
  },
  createPullRequestReview: async () => ({ id: '1', html_url: 'https://example.com/review/1' }),
  createPullRequestReviewComment: async () => ({ id: '2', html_url: 'https://example.com/review/comment/2' }),
  upsertStickyIssueComment: async () => ({ id: 3, html_url: 'https://example.com/comment/3', created: true }),
  listPullRequestReviewComments: async () => [],
  findReviewThreadIdForComment: async () => null,
  findReviewThreadForLocation: async () => null,
  resolvePullRequestReviewThread: async (_config, threadId) => ({
    threadId,
    isResolved: true,
  }),
  redactSecrets: (text) => text,
  createAppJwt: () => '',
  normalizePrivateKey: (key) => key,
  resolveBotGitIdentity: async () => ({
    gitUserName: 'test[bot]',
    gitUserEmail: '1+test[bot]@users.noreply.github.com',
  }),
};

describe('getPorcelainStatus', () => {
  it('preserves leading space on work-tree-only first line', async () => {
    const gitService = createGitService({
      githubApp: stubGithubApp,
      execFileAsync: async () => ({
        stdout: ' M src/app.ts\n',
        stderr: '',
      }),
    });
    const porcelain = await gitService.getPorcelainStatus('/repo');
    assert.equal(porcelain, ' M src/app.ts');
  });
});

describe('parsePorcelainStatus', () => {
  const gitService = createGitService({ githubApp: stubGithubApp });

  it('parses work-tree-only modified file on first line', () => {
    const files = gitService.parsePorcelainStatus(' M src/app.ts');
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'src/app.ts');
    assert.equal(files[0].kind, 'modified');
    assert.equal(files[0].statusCode, ' M');
  });

  it('parses work-tree-only deleted file on first line', () => {
    const files = gitService.parsePorcelainStatus(' D src/removed.ts');
    assert.equal(files[0].path, 'src/removed.ts');
    assert.equal(files[0].kind, 'deleted');
  });

  it('parses multiple lines including work-tree-only first line', () => {
    const files = gitService.parsePorcelainStatus(' M src/app.ts\n?? untracked.txt');
    assert.deepEqual(
      files.map((f) => ({ path: f.path, kind: f.kind })),
      [
        { path: 'src/app.ts', kind: 'modified' },
        { path: 'untracked.txt', kind: 'untracked' },
      ],
    );
  });

  it('uses destination path for renames', () => {
    const files = gitService.parsePorcelainStatus('R  old.ts -> new.ts');
    assert.equal(files[0].path, 'new.ts');
    assert.equal(files[0].kind, 'renamed');
  });
});

describe('remoteBranchExists', () => {
  it('is true when ls-remote returns a ref', async () => {
    const calls: { file: string; args: readonly string[]; cwd?: string }[] = [];
    const gitService = createGitService({
      githubApp: stubGithubApp,
      execFileAsync: async (file, args, options) => {
        calls.push({ file, args, cwd: options.cwd });
        return {
          stdout: 'abc123\trefs/heads/feature/project\n',
          stderr: '',
        };
      },
    });

    assert.equal(await gitService.remoteBranchExists('/workspace/agent', 'feature/project', 'tok'), true);
    assert.deepEqual(calls[0], {
      file: 'git',
      args: [...buildGitAuthArgs('tok'), 'ls-remote', '--heads', 'origin', 'feature/project'],
      cwd: '/workspace/agent',
    });
  });

  it('is false when ls-remote returns empty', async () => {
    const gitService = createGitService({
      githubApp: stubGithubApp,
      execFileAsync: async () => ({ stdout: '', stderr: '' }),
    });
    assert.equal(await gitService.remoteBranchExists('/workspace/agent', 'feature/missing', 'tok'), false);
  });
});

describe('buildGitAuthArgs', () => {
  it('scopes a basic auth header to github.com', () => {
    const basic = Buffer.from('x-access-token:ghs_secret', 'utf8').toString('base64');
    assert.deepEqual(buildGitAuthArgs('ghs_secret'), [
      '-c',
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
    ]);
  });

  it('builds a clone URL without credentials', () => {
    assert.equal(buildPlainCloneUrl('acme', 'demo'), 'https://github.com/acme/demo.git');
  });
});

describe('networked git calls carry per-command auth', () => {
  function recordingService(stdout = '') {
    const calls: { args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
    const gitService = createGitService({
      githubApp: stubGithubApp,
      execFileAsync: async (_file, args, options) => {
        calls.push({ args, env: options.env });
        return { stdout, stderr: '' };
      },
    });
    return { calls, gitService };
  }

  const auth = buildGitAuthArgs('tok');
  const startsWithAuth = (args: readonly string[]) =>
    assert.deepEqual(args.slice(0, auth.length), auth);

  it('clone uses the plain URL and auth args', async () => {
    const { calls, gitService } = recordingService();
    await gitService.shallowClone({
      owner: 'acme',
      name: 'demo',
      branch: 'main',
      targetDir: '/ws',
      token: 'tok',
    });
    startsWithAuth(calls[0].args);
    assert.ok(calls[0].args.includes('clone'));
    assert.ok(calls[0].args.includes('https://github.com/acme/demo.git'));
    assert.ok(!calls[0].args.some((a) => a.includes('x-access-token:tok')));
    assert.equal(calls[0].env?.GIT_TERMINAL_PROMPT, '0');
    assert.equal(calls[0].env?.GIT_CONFIG_NOSYSTEM, '1');
  });

  it('fetch uses auth args', async () => {
    const { calls, gitService } = recordingService();
    await gitService.fetchAndCheckoutBranch('/ws', 'feature', 'tok');
    startsWithAuth(calls[0].args);
    assert.equal(calls[0].args[auth.length], 'fetch');
  });

  it('ensureRemoteRef fetch uses auth args', async () => {
    const calls: (readonly string[])[] = [];
    const gitService = createGitService({
      githubApp: stubGithubApp,
      execFileAsync: async (_file, args) => {
        calls.push(args);
        if (args[0] === 'rev-parse') {
          throw new Error('missing');
        }
        return { stdout: '', stderr: '' };
      },
    });
    const result = await gitService.ensureRemoteRef('/ws', 'main', 'tok');
    assert.equal(result.fetched, true);
    startsWithAuth(calls[1]);
    assert.equal(calls[1][auth.length], 'fetch');
  });

  it('push uses auth args and never rewrites the remote URL', async () => {
    const { calls, gitService } = recordingService();
    await gitService.pushBranch('/ws', 'feature', { token: 'tok' });
    assert.equal(calls.length, 1);
    startsWithAuth(calls[0].args);
    assert.deepEqual(calls[0].args.slice(auth.length), ['push', '-u', 'origin', 'feature']);
  });
});
