import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, it } from 'node:test';
import { createGitService } from './git-service';
import type { GithubAppService } from './github-app';

const FAKE_TOKEN = 'ghs_fakeTokenValue1234567890abcdef';
const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** Bare origin with `main` and `feature`; clones go through the service. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-credentials-'));
  roots.push(root);
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, seed);
  git(seed, 'config', 'user.name', 'Test');
  git(seed, 'config', 'user.email', 'test@example.com');
  git(seed, 'config', 'commit.gpgsign', 'false');
  git(seed, 'checkout', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'initial');
  git(seed, 'push', '-u', 'origin', 'main');
  git(seed, 'checkout', '-b', 'feature');
  fs.writeFileSync(path.join(seed, 'feature.txt'), 'feature\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'feature');
  git(seed, 'push', '-u', 'origin', 'feature');

  const githubApp = { redactSecrets: (text: string) => text } as unknown as GithubAppService;
  // Local paths ignore the github.com-scoped extraheader, so auth args are harmless here.
  const gitService = createGitService({
    githubApp,
    workspaceRoot: root,
    buildCloneUrl: () => origin,
  });
  return { root, origin, gitService };
}

function assertNoToken(workspaceDir: string) {
  const remoteUrl = git(workspaceDir, 'config', '--get', 'remote.origin.url');
  assert.ok(!remoteUrl.includes('x-access-token'), `remote url leaked token: ${remoteUrl}`);
  const config = fs.readFileSync(path.join(workspaceDir, '.git', 'config'), 'utf8');
  assert.ok(!config.includes(FAKE_TOKEN), '.git/config contains the token');
  assert.ok(!config.includes(Buffer.from(`x-access-token:${FAKE_TOKEN}`).toString('base64')));
  assert.ok(!/extraheader/i.test(config), '.git/config contains an extraheader');
}

afterEach(() => {
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('git credentials stay out of the workspace', () => {
  it('clone, fetch and push never write the token to .git/config', async () => {
    const { root, origin, gitService } = setup();
    const workspaceDir = path.join(root, 'workspace');

    await gitService.shallowClone({
      owner: 'acme',
      name: 'demo',
      branch: 'main',
      targetDir: workspaceDir,
      token: FAKE_TOKEN,
    });
    assertNoToken(workspaceDir);

    assert.equal(await gitService.remoteBranchExists(workspaceDir, 'feature', FAKE_TOKEN), true);
    await gitService.fetchAndCheckoutBranch(workspaceDir, 'feature', FAKE_TOKEN);
    assert.equal(git(workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
    assertNoToken(workspaceDir);

    git(workspaceDir, 'config', 'user.name', 'Test');
    git(workspaceDir, 'config', 'user.email', 'test@example.com');
    git(workspaceDir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(workspaceDir, 'change.txt'), 'change\n');
    await gitService.commitAll(workspaceDir, 'change');
    await gitService.pushBranch(workspaceDir, 'feature', { token: FAKE_TOKEN });
    assertNoToken(workspaceDir);

    assert.equal(
      git(origin, 'rev-parse', 'refs/heads/feature'),
      git(workspaceDir, 'rev-parse', 'HEAD'),
    );
  });
});
