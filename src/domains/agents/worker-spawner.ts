import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { getLogger } from '../../lib/logger';
import { redactText } from '../../lib/redact';
import { CodedError, type Agent, type AgentJob, type Repo, type SpawnFn } from '../../types';
import type { AgentRepository } from './agent.repository';
import { getAgentMode } from './agent.types';

const WORKER_ENTRY = path.join(__dirname, '..', '..', 'entrypoints', 'workers', 'agent-worker');

function resolveWorkerLaunch(): { executable: string; args: string[] } {
  const compiled = `${WORKER_ENTRY}.js`;
  if (fs.existsSync(compiled)) {
    return { executable: process.execPath, args: [compiled] };
  }

  const source = `${WORKER_ENTRY}.ts`;
  if (!fs.existsSync(source)) {
    throw new Error(`Agent worker entry not found (tried ${compiled} and ${source})`);
  }

  const tsxCli = require.resolve('tsx/cli');
  return { executable: process.execPath, args: [tsxCli, source] };
}

type FsLike = Pick<
  typeof import('fs'),
  'mkdirSync' | 'existsSync' | 'writeFileSync' | 'appendFileSync'
>;

export interface WorkerSpawner {
  start: (agent: Agent) => void;
  kill: (agentId: string) => ChildProcess | undefined;
  has: (agentId: string) => boolean;
  /** True while a killed worker for this agent has not yet exited. */
  isTerminating: (agentId: string) => boolean;
  activeCount: () => number;
  shutdown: () => Promise<void>;
}

const DEFAULT_SHUTDOWN_WAIT_MS = 30_000;

/** Branch the post-run check config is read from (see worker/verification.ts). */
function resolveChecksBaseBranch(
  agent: Agent,
  getRepo?: (repoId: string) => Repo | undefined,
): string {
  if (agent.useExistingBranch) {
    return getRepo?.(agent.repoId)?.defaultBranch || agent.baseBranch;
  }
  return agent.baseBranch;
}

export function createWorkerSpawner(options: {
  repository: AgentRepository;
  dataDir: string;
  workspaceRoot: string;
  agentTimeoutMs: number;
  shutdownWaitMs?: number;
  fs?: FsLike;
  path?: typeof path;
  spawn?: SpawnFn;
  /** Repo lookup for the checks base branch; absent repos return undefined. */
  getRepo?: (repoId: string) => Repo | undefined;
  onWorkerExit: (
    agentId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    info: { terminated: boolean },
  ) => void;
  onWorkerError: (agentId: string, message: string) => void;
}): WorkerSpawner {
  const fsImpl = options.fs || fs;
  const pathImpl = options.path || path;
  const spawnImpl = options.spawn || spawn;
  const workers = new Map<string, ChildProcess>();
  // Killed workers stay here until they actually exit, so a retry cannot
  // start a new worker on the same workspace while the old one tears down.
  const terminating = new Map<string, ChildProcess>();

  /** Forget `child` for `agentId`; returns true if it had been killed. */
  function forget(agentId: string, child: ChildProcess): boolean {
    if (terminating.get(agentId) === child) {
      terminating.delete(agentId);
      return true;
    }
    if (workers.get(agentId) === child) {
      workers.delete(agentId);
    }
    return false;
  }

  function pumpStream(stream: NodeJS.ReadableStream | null | undefined, logPath: string): void {
    stream?.on('data', (chunk: Buffer) => {
      fsImpl.appendFileSync(logPath, redactText(chunk.toString('utf8')), 'utf8');
    });
  }

  function start(agent: Agent): void {
    const mode = getAgentMode(agent);
    if (mode === 'interactive' || mode === 'loop') {
      // Legacy records are read-only: they are failed at startup and can never be
      // retried, so a legacy job must not run as a batch.
      throw new CodedError(`Legacy ${mode} sessions are read-only`, 'VALIDATION_ERROR');
    }
    const log = getLogger().child({
      agentId: agent.agentId,
      repoId: agent.repoId,
      workspaceId: agent.workspaceId,
    });
    log.info({ mode }, 'Starting agent worker');

    const agentDir = options.repository.getAgentDir(agent.agentId);
    fsImpl.mkdirSync(agentDir, { recursive: true });
    const logPath = options.repository.getLogPath(agent.agentId);
    if (!fsImpl.existsSync(logPath)) {
      fsImpl.writeFileSync(logPath, '', 'utf8');
    }

    const job: AgentJob = {
      agentId: agent.agentId,
      workspaceId: agent.workspaceId,
      repoId: agent.repoId,
      mode,
      prompt: agent.prompt,
      systemPrompt: agent.systemPrompt || undefined,
      baseBranch: agent.baseBranch,
      agentBranch: agent.agentBranch,
      useExistingBranch: agent.useExistingBranch,
      // Post-run checks are read from the repo default branch when the run works
      // on an existing branch, otherwise from the branch it was created from.
      checksBaseBranch: resolveChecksBaseBranch(agent, options.getRepo),
      commitMessage: agent.commitMessage,
      push: agent.push,
      pushOnFailure: agent.pushOnFailure,
      autoApprovePermissions: agent.autoApprovePermissions,
      model: agent.model || undefined,
      // Pass review-specific fields if present (review mode)
      ...(mode === 'review' && agent.review?.headBranch
        ? { headBranch: agent.review.headBranch as unknown as string }
        : {}),
      ...(mode === 'review' && agent.review?.background
        ? { background: agent.review.background as unknown as string | undefined }
        : {}),
      agentTimeoutMs: options.agentTimeoutMs,
      dataDir: options.dataDir,
      workspaceRoot: options.workspaceRoot,
      workspaceDir: options.repository.getWorkspaceDir(agent.workspaceId),
      logPath,
    };

    const jobPath = pathImpl.join(agentDir, 'job.json');
    fsImpl.writeFileSync(jobPath, `${JSON.stringify(job, null, 2)}\n`, 'utf8');

    const { executable, args } = resolveWorkerLaunch();
    const child = spawnImpl(executable, args, {
      env: {
        ...process.env,
        LOCALAGENT_JOB_FILE: jobPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });

    workers.set(agent.agentId, child);
    pumpStream(child.stdout, logPath);
    pumpStream(child.stderr, logPath);

    child.on('exit', (code, signal) => {
      const terminated = forget(agent.agentId, child);
      options.onWorkerExit(agent.agentId, code, signal, { terminated });
    });

    child.on('error', (err) => {
      forget(agent.agentId, child);
      options.onWorkerError(agent.agentId, err.message);
    });
  }

  function kill(agentId: string): ChildProcess | undefined {
    const child = workers.get(agentId);
    if (!child) {
      return undefined;
    }
    workers.delete(agentId);
    if (child.exitCode == null && child.signalCode == null) {
      terminating.set(agentId, child);
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    }
    return child;
  }

  return {
    start,
    kill,
    has: (agentId) => workers.has(agentId),
    isTerminating: (agentId) => terminating.has(agentId),
    activeCount: () => workers.size,
    shutdown: () => {
      getLogger().info({ workerCount: workers.size }, 'Shutting down agent workers');
      const children = [...workers.values(), ...terminating.values()];

      for (const child of children) {
        if (!child.killed) {
          child.kill('SIGTERM');
        }
      }

      workers.clear();
      terminating.clear();

      if (children.length === 0) {
        return Promise.resolve();
      }

      const shutdownWaitMs = options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS;

      return new Promise((resolve) => {
        let remaining = children.length;
        let settled = false;

        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve();
        };

        const onDone = () => {
          remaining -= 1;
          if (remaining <= 0) {
            finish();
          }
        };

        const timer = setTimeout(() => {
          getLogger().warn(
            { workerCount: children.length, shutdownWaitMs },
            'Worker shutdown timed out waiting for child processes',
          );
          finish();
        }, shutdownWaitMs);
        timer.unref();

        for (const child of children) {
          child.once('exit', onDone);
          child.once('error', onDone);
        }
      });
    },
  };
}
