import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import {
  formatReviewMarkdown,
  formatReviewSummaryMarkdown,
  partitionReviewComments,
  type GithubLineReviewComment,
} from '../../../integrations/open-code-review/format-review';
import type { PullRequestReviewCommentSummary } from '../../../services/github-app';
import { dedupeOcrComments } from '../../../integrations/open-code-review/dedupe-comments';
import { resolveReviewProvider } from '../../../lib/llm-provider';
import {
  getOcrFileTimeoutMinutes,
  getOcrLlmTimeoutSeconds,
  getOcrReviewConcurrency,
  writeOcrConfig,
  removeOcrConfig,
  runOcrReview,
  runOcrSessionShow,
} from '../../../integrations/open-code-review/runner';
import type { OcrComment, OcrReviewEnvelope } from '../../../integrations/open-code-review/types';
import { extractOcrTokenUsage } from '../../../integrations/open-code-review/token-usage';
import { buildReviewBackground, readParentTranscriptLines } from '../../../lib/review-background';
import {
  isFindingAutoEligible,
  normalizeReviewFindings,
  sortFindingsForAutofix,
  splitFindingsIntoBatches,
} from '../../../lib/review-findings';
import { normalizeRepoAutofixSettings } from '../../repos/repo.repository';
import { appendLog, readAgentRecord, updateAgentRecord } from './agent-state-writer';
import { loadReviewRepoConfigFromBase } from './review-repo-config';
import {
  REVIEW_CHECK_NAME,
  checkOutputForComplete,
  checkOutputForInProgress,
  conclusionForReviewComplete,
} from '../../../lib/review-github-check';
import type {
  AgentJob,
  AgentReviewCheckConclusion,
  AgentReviewMetadata,
  AppConfig,
  Repo,
  ReviewAutofixPlan,
  ReviewFindingRecord,
} from '../../../types';
import type { WorkerContext } from './worker-context';

const execFileAsync = promisify(execFile);

/** Hidden marker identifying the sticky review summary comment on a PR. */
export const REVIEW_SUMMARY_COMMENT_MARKER = '<!-- localagent-box:review-summary -->';

/** Body of the PR review that carries this run's inline findings. */
const REVIEW_LINE_COMMENTS_BODY =
  'Inline findings from the localagent-box code review. See the **Code Review** summary comment on this PR for the run summary.';

/**
 * Pairs each submitted line comment with the comment GitHub created for it.
 * Each one takes the first not-yet-used posted comment at the same path and
 * line range. GitHub's listing order is not guaranteed to match submission
 * order, so a strict forward cursor would let one out-of-order comment leave
 * every later finding unlinked — and its thread unresolvable after a fix.
 * Comments at duplicate locations still pair up in listing order.
 */
export function matchPostedReviewComments(
  lineComments: Array<Pick<GithubLineReviewComment, 'path' | 'line' | 'start_line'>>,
  postedComments: PullRequestReviewCommentSummary[],
): Array<PullRequestReviewCommentSummary | null> {
  const used = new Set<number>();
  return lineComments.map((lineComment) => {
    const matchIndex = postedComments.findIndex((candidate, index) => {
      if (used.has(index) || candidate.path !== lineComment.path) return false;
      if (candidate.line === null || candidate.line !== lineComment.line) return false;
      return typeof lineComment.start_line === 'number'
        ? candidate.start_line === lineComment.start_line
        : candidate.start_line === null || candidate.start_line === candidate.line;
    });
    if (matchIndex < 0) return null;
    used.add(matchIndex);
    return postedComments[matchIndex];
  });
}

export function resolveReviewRunConfig(config: AppConfig, job: AgentJob): AppConfig {
  if (job.model) {
    return { ...config, reviewModel: job.model };
  }
  return config;
}

async function resolveHeadSha(workspaceDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir });
    const sha = stdout.trim();
    return sha || null;
  } catch {
    return null;
  }
}

function loadParentTranscript(dataDir: string, parentAgentId: string): string {
  const conversationPath = path.join(dataDir, 'agents', parentAgentId, 'conversation.jsonl');
  if (!fs.existsSync(conversationPath)) {
    return '';
  }
  try {
    const lines = fs.readFileSync(conversationPath, 'utf8').trim().split('\n');
    return readParentTranscriptLines(lines);
  } catch {
    return '';
  }
}

/** Atomically replaces review-findings.json (temp file + rename). */
function writeFindingsAtomic(findingsPath: string, findings: ReviewFindingRecord[]): void {
  fs.mkdirSync(path.dirname(findingsPath), { recursive: true });
  const tempPath = `${findingsPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(findings, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tempPath, findingsPath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

/**
 * Atomically writes review-autofix-plan.json, or removes the file when the
 * plan is null (autofix disabled or no eligible findings).
 */
function writePlanAtomic(planPath: string, plan: ReviewAutofixPlan | null): void {
  if (plan === null) {
    try {
      fs.unlinkSync(planPath);
    } catch {
      // nothing to remove
    }
    return;
  }
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  const tempPath = `${planPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tempPath, planPath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

/**
 * Materializes review-autofix-plan.json from the repository's snapshotted
 * autofix settings and the eligible findings (plan Phase 5, task 1–3).
 *
 * Returns null (and removes any stale plan file) when autofix is disabled,
 * repository settings are unavailable, or no finding is auto-eligible.
 */
function materializeAutofixPlan(params: {
  repoId: string;
  repoAutofix: unknown;
  findings: ReviewFindingRecord[];
  reviewedSha: string | null;
  baseBranch: string | null;
  headBranch: string;
  prNumber: number | null;
}): ReviewAutofixPlan | null {
  const settings = normalizeRepoAutofixSettings(params.repoAutofix);
  if (settings.severityThreshold === 'disabled') {
    return null;
  }
  const eligible = sortFindingsForAutofix(
    params.findings.filter((finding) => isFindingAutoEligible(finding, settings.severityThreshold)),
  );
  if (eligible.length === 0) {
    return null;
  }
  const groups = splitFindingsIntoBatches(eligible, settings.maxFindingsPerBatch);
  return {
    schemaVersion: 1,
    snapshot: {
      severityThreshold: settings.severityThreshold,
      maxFindingsPerBatch: settings.maxFindingsPerBatch,
      reviewedSha: params.reviewedSha,
      baseBranch: params.baseBranch || params.headBranch,
      headBranch: params.headBranch,
      prNumber: params.prNumber,
      snapshottedAt: new Date().toISOString(),
    },
    chainStatus: 'running',
    batches: groups.map((group, index) => ({
      index,
      findingIds: group.map((finding) => finding.id),
      agentId: null,
      status: 'pending',
    })),
    nextBatchIndex: 0,
    verification: { status: 'none', agentId: null },
  };
}

/**
 * Reads a repo from the worker's repos store without the full repo service.
 * Used by paths that need `owner`/`name` for GitHub calls on a context that
 * never ran `prepareWorkspace` (worker crash path). Returns null when the
 * repo record is missing or unreadable.
 */
function readRepoFromStore(job: Pick<AgentJob, 'dataDir' | 'repoId'>): Repo | null {
  try {
    const reposPath = path.join(job.dataDir, 'repos.json');
    if (!fs.existsSync(reposPath)) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(reposPath, 'utf8')) as { repos?: Repo[] };
    return raw.repos?.find((entry) => entry.repoId === job.repoId) ?? null;
  } catch {
    return null;
  }
}

/**
 * Creates the `localagent-box / review` check run for the review's PR head
 * SHA and persists the check metadata onto the agent record. Extracted from
 * `startReviewCheck` so the post-OCR PR-lookup retry can also create the
 * check when a transient pre-OCR lookup failure skipped it.
 *
 * Returns the created check-run id, or null when creation failed (non-fatal;
 * prNumber/headSha are still persisted so comment posting can reuse them).
 */
async function createReviewCheckRun(
  ctx: WorkerContext,
  prNumber: number,
  headSha: string,
): Promise<number | null> {
  const { config, githubApp, job, logPath, agentsStore } = ctx;
  const repo = ctx.repo;
  if (!repo) {
    return null;
  }
  // The pre-existing review metadata must survive every persist below.
  const agentRecord = readAgentRecord(agentsStore, job.agentId);
  const existingReview = agentRecord?.review ?? null;

  try {
    appendLog(logPath, `Creating check run "${REVIEW_CHECK_NAME}" on ${headSha.slice(0, 7)}`);
    const check = await githubApp.createCheckRun(config, repo.owner, repo.name, {
      name: REVIEW_CHECK_NAME,
      headSha,
      status: 'in_progress',
      startedAt: new Date().toISOString(),
      output: checkOutputForInProgress(),
    });
    appendLog(logPath, `Check run created: id=${check.id}`);

    const review: Partial<AgentReviewMetadata> = {
      prNumber,
      headSha,
      githubCheckRunId: check.id,
      githubCheckHeadSha: headSha,
      githubCheckConclusion: null,
    };
    updateAgentRecord(agentsStore, job.agentId, {
      review: { ...existingReview, ...review } as AgentReviewMetadata,
    });
    return check.id;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(logPath, `Warning: creating check run failed — ${message}`);
    // Still persist prNumber/headSha so comment posting can reuse the lookup.
    updateAgentRecord(agentsStore, job.agentId, {
      review: { ...existingReview, prNumber, headSha } as AgentReviewMetadata,
    });
    return null;
  }
}

/**
 * Looks up the PR for the review's head branch and creates the
 * `localagent-box / review` check run on the PR head SHA, before OCR.
 *
 * Returns the PR number, head SHA, and created check-run id (null when there
 * is no matching PR or creation failed — both are non-fatal).
 */
async function startReviewCheck(
  ctx: WorkerContext,
  headBranch: string,
): Promise<{
  prNumber: number | null;
  headSha: string | null;
  checkRunId: number | null;
  lookupFailed: boolean;
}> {
  const { githubApp, logPath } = ctx;
  const repo = ctx.repo;
  if (!repo) {
    return { prNumber: null, headSha: null, checkRunId: null, lookupFailed: false };
  }

  let prNumber: number | null = null;
  let headSha: string | null = null;
  try {
    appendLog(logPath, `Searching for PR with head branch ${headBranch}`);
    const pr = await githubApp.findPullRequestByHead(ctx.config, repo.owner, repo.name, headBranch);
    if (pr && typeof pr.number === 'number') {
      prNumber = pr.number;
      headSha = pr.head?.sha || null;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(logPath, `Warning: PR lookup failed — ${message}`);
    return { prNumber: null, headSha: null, checkRunId: null, lookupFailed: true };
  }

  if (!prNumber || !headSha) {
    appendLog(logPath, `No matching open PR with head SHA for branch ${headBranch}, skipping check`);
    return { prNumber, headSha, checkRunId: null, lookupFailed: false };
  }

  const checkRunId = await createReviewCheckRun(ctx, prNumber, headSha);
  return { prNumber, headSha, checkRunId, lookupFailed: false };
}

/**
 * PATCHes the review's check run to a terminal state. Best-effort: failures
 * are logged warnings and never affect the review's local outcome.
 *
 * `summaryOverride` replaces the default per-conclusion summary text (used by
 * the worker crash path, which wants the actual error message).
 */
export async function completeReviewCheck(
  ctx: WorkerContext,
  checkRunId: number,
  conclusion: AgentReviewCheckConclusion,
  findings: ReviewFindingRecord[],
  summaryMarkdown?: string | null,
  summaryOverride?: string,
): Promise<void> {
  const { config, githubApp, logPath, agentsStore, job } = ctx;
  let repo = ctx.repo;
  if (!repo) {
    // A context rebuilt after a worker crash never ran prepareWorkspace, so
    // hydrate the repo from the repos store (same store workspace setup uses).
    repo = readRepoFromStore(job) ?? undefined;
    ctx.repo = repo;
  }
  if (!repo) {
    return;
  }
  try {
    const output = summaryOverride
      ? checkOutputForComplete({ conclusion, findings: [], summary: summaryOverride })
      : checkOutputForComplete({ conclusion, findings, summaryMarkdown });
    await githubApp.updateCheckRun(config, repo.owner, repo.name, checkRunId, {
      status: 'completed',
      conclusion,
      completedAt: new Date().toISOString(),
      output,
    });
    appendLog(logPath, `Check run ${checkRunId} completed with ${conclusion}`);
    const finishedRecord = readAgentRecord(agentsStore, job.agentId);
    // Only persist when the check still belongs to this attempt, so a
    // concurrently created check run (e.g. a retry) is never clobbered.
    if (finishedRecord?.review?.githubCheckRunId === checkRunId) {
      updateAgentRecord(agentsStore, job.agentId, {
        review: {
          ...finishedRecord.review,
          githubCheckConclusion: conclusion,
        } as AgentReviewMetadata,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(logPath, `Warning: updating check run ${checkRunId} failed — ${message}`);
  }
}

export async function runReviewJob(ctx: WorkerContext): Promise<void> {
  const { job, logPath, config, agentsStore, githubApp } = ctx;

  appendLog(logPath, 'Starting review agent workflow');

  const headBranch = job.headBranch || job.agentBranch;
  if (!headBranch) {
    throw new Error('Review mode requires a head branch');
  }

  appendLog(logPath, `Base: ${job.baseBranch}, Head: ${headBranch}`);

  const agentRecord = readAgentRecord(agentsStore, job.agentId);
  // Review config comes from the base branch so the PR under review cannot
  // change its own review instructions or OCR rules.
  const { overrides: repoPromptOverrides, notes: repoConfigNotes } =
    await loadReviewRepoConfigFromBase(job.workspaceDir, job.baseBranch);
  for (const note of repoConfigNotes) {
    appendLog(logPath, note);
  }
  const parentAgent =
    agentRecord?.parentAgentId && !agentRecord.review?.background
      ? readAgentRecord(agentsStore, agentRecord.parentAgentId)
      : null;
  const parentContext = parentAgent
    ? loadParentTranscript(job.dataDir, parentAgent.agentId)
    : null;

  const background = buildReviewBackground(
    agentRecord || {
      agentId: job.agentId,
      workspaceId: job.workspaceId,
      repoId: job.repoId,
      mode: 'review',
      prompt: job.prompt || '',
      systemPrompt: job.systemPrompt || null,
      baseBranch: job.baseBranch,
      agentBranch: job.agentBranch,
      commitMessage: job.commitMessage,
      push: job.push,
      pushOnFailure: job.pushOnFailure,
      model: job.model || null,
      status: 'running',
      commitSha: null,
      pushed: false,
      filesChanged: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      branch: null,
      error: null,
      result: null,
      review: {
        baseBranch: job.baseBranch,
        headBranch,
        background: job.background || null,
      },
      parentAgentId: null,
    },
    repoPromptOverrides,
    parentContext,
    parentAgent?.prompt,
  );

  const existingReview = agentRecord?.review;
  let verificationMeta: Pick<
    AgentReviewMetadata,
    'purpose' | 'autofixIneligible' | 'sourceReviewAgentId'
  > = {};
  if (
    existingReview &&
    (existingReview.purpose === 'verification' || existingReview.autofixIneligible === true)
  ) {
    verificationMeta = {
      purpose: 'verification',
      autofixIneligible: true,
      sourceReviewAgentId: existingReview.sourceReviewAgentId || job.agentId,
    };
  }

  const runConfig = resolveReviewRunConfig(config, job);

  // PR lookup + check-run creation happen before OCR so the check appears as
  // soon as the review starts. Both steps are non-fatal.
  const started = await startReviewCheck(ctx, headBranch);
  let foundPrNumber = started.prNumber;
  let headSha = started.headSha;
  // Updated when the post-OCR retry recovers the PR lookup and creates the
  // check run the pre-OCR failure skipped.
  let checkRunId = started.checkRunId;
  const prLookupFailed = started.lookupFailed;

  let ocrResult: OcrReviewEnvelope | null = null;
  let ocrFailed = false;
  let ocrErrorMessage: string | null = null;

  try {
    writeOcrConfig(runConfig, job.workspaceDir);
    appendLog(logPath, 'OCR config written to workspace');
    appendLog(
      logPath,
      `Running OCR review (${job.baseBranch}..${headBranch}) provider=${resolveReviewProvider(runConfig)} model=${runConfig.reviewModel || runConfig.opencodeModel || 'llama3.2'} fileTimeout=${getOcrFileTimeoutMinutes()}m llmTimeout=${getOcrLlmTimeoutSeconds()}s concurrency=${getOcrReviewConcurrency()}`,
    );
    ocrResult = await runOcrReview({
      config: runConfig,
      workspaceDir: job.workspaceDir,
      baseBranch: job.baseBranch,
      headBranch,
      background: background || undefined,
      exclude: repoPromptOverrides?.review?.exclude,
      effort: repoPromptOverrides?.review?.effort,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(logPath, `OCR review failed: ${message}`);
    ocrFailed = true;
    ocrErrorMessage = message;
  } finally {
    removeOcrConfig(job.workspaceDir);
  }

  if (ocrFailed || !ocrResult) {
    if (checkRunId) {
      await completeReviewCheck(ctx, checkRunId, 'failure', [], null);
    }
    updateAgentRecord(agentsStore, job.agentId, {
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error: ocrErrorMessage,
    });
    return;
  }

  // Exact duplicates are dropped once on the OCR comments so the saved result,
  // persisted findings, and posted comments stay in step.
  const rawComments: OcrComment[] | null = Array.isArray(ocrResult.comments) ? ocrResult.comments : null;
  const dedupedComments = rawComments ? dedupeOcrComments(rawComments) : null;
  if (rawComments && dedupedComments && dedupedComments.length < rawComments.length) {
    appendLog(logPath, `Dropped ${rawComments.length - dedupedComments.length} exact duplicate comment(s)`);
  }
  const successfulOcrResult: OcrReviewEnvelope = dedupedComments
    ? {
        ...ocrResult,
        comments: dedupedComments,
        ...(typeof ocrResult.summary === 'object' && ocrResult.summary !== null
          ? { summary: { ...ocrResult.summary, comments: dedupedComments.length } }
          : {}),
      }
    : ocrResult;

  let storedPath = '';
  try {
    const agentDir = path.join(job.dataDir, 'agents', job.agentId);
    fs.mkdirSync(agentDir, { recursive: true });
    storedPath = path.join(agentDir, 'review-result.json');
    fs.writeFileSync(storedPath, JSON.stringify(successfulOcrResult, null, 2));
    appendLog(logPath, `OCR result saved to ${storedPath}`);

    if (successfulOcrResult.session_id) {
      try {
        const sessionDetail = await runOcrSessionShow({
          workspaceDir: job.workspaceDir,
          sessionId: successfulOcrResult.session_id,
        });
        const sessionPath = path.join(agentDir, 'review-session.json');
        fs.writeFileSync(sessionPath, JSON.stringify(sessionDetail ?? {}, null, 2));
        appendLog(logPath, `OCR session saved to ${sessionPath}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        appendLog(logPath, `Warning: OCR session show failed — ${message}`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(logPath, `Warning: saving OCR result failed — ${message}`);
  }

  if (!headSha) {
    headSha = await resolveHeadSha(job.workspaceDir);
  }

  const findingsPath = path.join(job.dataDir, 'agents', job.agentId, 'review-findings.json');
  let findings: ReviewFindingRecord[] = [];
  try {
    findings = normalizeReviewFindings(job.agentId, successfulOcrResult, headSha);
    writeFindingsAtomic(findingsPath, findings);
    appendLog(logPath, `Persisted ${findings.length} structured finding(s)`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(logPath, `Warning: persisting review findings failed — ${message}`);
  }

  const persistFindings = (reason: string): void => {
    try {
      writeFindingsAtomic(findingsPath, findings);
      appendLog(logPath, `${reason}: review-findings.json updated`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendLog(logPath, `Warning: ${reason} — persisting findings failed — ${message}`);
    }
  };

  let githubReviewId: string | null = null;
  let githubWarning: string | null = null;
  const repo = ctx.repo;

  // Retry the PR lookup when the pre-OCR lookup failed (transient GitHub
  // error) so comment posting is not permanently skipped by a hiccup.
  if (!foundPrNumber && prLookupFailed && repo && ctx.repo) {
    appendLog(logPath, `Retrying PR lookup for head branch ${headBranch}`);
    try {
      const pr = await githubApp.findPullRequestByHead(
        ctx.config,
        ctx.repo.owner,
        ctx.repo.name,
        headBranch,
      );
      if (pr && typeof pr.number === 'number') {
        foundPrNumber = pr.number;
        if (!headSha) {
          headSha = pr.head?.sha || null;
        }
        // The pre-OCR failure skipped check creation; create it now so the
        // run still reports a check instead of the required check being
        // permanently absent. Late check beats missing check.
        if (!checkRunId && headSha) {
          checkRunId = await createReviewCheckRun(ctx, foundPrNumber, headSha);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendLog(logPath, `Warning: PR lookup retry failed — ${message}`);
    }
  }

  // Complete the check run before posting PR comments; comments can fail
  // without rolling back the check.
  if (checkRunId) {
    const conclusion = conclusionForReviewComplete(findings);
    await completeReviewCheck(
      ctx,
      checkRunId,
      conclusion,
      findings,
      formatReviewSummaryMarkdown(successfulOcrResult),
    );
  }

  try {
    if (foundPrNumber && repo) {
      appendLog(logPath, `Posting review to GitHub for PR #${foundPrNumber}`);
      const { lineComments, fileComments } = partitionReviewComments(successfulOcrResult);

      if (lineComments.length > 0) {
        appendLog(
          logPath,
          `Posting ${lineComments.length} line comment(s) and ${fileComments.length} file comment(s)`,
        );
      } else if (fileComments.length > 0) {
        appendLog(logPath, `Posting ${fileComments.length} file comment(s)`);
      }

      const lineCommentPayload = lineComments.map((comment) => ({
        path: comment.path,
        body: comment.body,
        line: comment.line,
        ...(comment.side ? { side: comment.side } : {}),
        ...(typeof comment.start_line === 'number' ? { start_line: comment.start_line } : {}),
        ...(comment.start_side ? { start_side: comment.start_side } : {}),
      }));

      // Line comments go out as a PR review; the run summary lives in one
      // sticky conversation comment that every run updates in place. The
      // summary is written last so it can point at each posted inline comment
      // instead of repeating its detail.
      let postFileCommentsSeparately = true;
      let reviewCommentsListed = false;
      let lineCommentsPosted = false;
      const inlineLinks = new Map<number, string | null>();
      if (lineComments.length > 0) {
        try {
          const reviewResponse = await githubApp.createPullRequestReview(
            config,
            repo.owner,
            repo.name,
            foundPrNumber,
            {
              body: REVIEW_LINE_COMMENTS_BODY,
              event: 'COMMENT',
              comments: lineCommentPayload,
            },
          );
          githubReviewId = reviewResponse.id ? String(reviewResponse.id) : null;
          lineCommentsPosted = true;
          appendLog(logPath, `GitHub PR #${foundPrNumber} line comments posted`);
        } catch (lineCommentErr) {
          const lineCommentMessage =
            lineCommentErr instanceof Error ? lineCommentErr.message : String(lineCommentErr);
          appendLog(
            logPath,
            `Warning: line comments failed — ${lineCommentMessage}, including all findings in the summary comment`,
          );
          postFileCommentsSeparately = false;
        }
      }

      // Map line comments created inside the submitted review back onto
      // findings, validated against path/line; unmatched ones stay unlinked.
      if (githubReviewId && lineComments.length > 0 && typeof foundPrNumber === 'number') {
        try {
          const postedComments = await githubApp.listPullRequestReviewComments(
            config,
            repo.owner,
            repo.name,
            foundPrNumber,
            githubReviewId,
          );
          reviewCommentsListed = postedComments.length >= lineComments.length;
          if (reviewCommentsListed) {
            const matches = matchPostedReviewComments(lineComments, postedComments);
            let mapped = 0;
            for (const [index, lineComment] of lineComments.entries()) {
              const matched = matches[index];
              if (!matched) {
                appendLog(
                  logPath,
                  `Warning: could not map a GitHub comment to finding ordinal ${lineComment.ordinal}; leaving it unlinked`,
                );
                continue;
              }
              const record = findings[lineComment.ordinal];
              if (!record) {
                continue;
              }
              record.github.reviewId = githubReviewId;
              record.github.commentId = matched.id;
              record.github.commentUrl = matched.html_url || null;
              record.github.resolutionStatus = 'pending';
              mapped += 1;
            }
            appendLog(logPath, `Mapped ${mapped} line comment(s) onto findings`);
            if (mapped > 0) {
              persistFindings('Comment mapping');
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          appendLog(logPath, `Warning: listing review comments for mapping failed — ${message}`);
        }
      }

      // Every line comment is inline once the review posted, mapped or not;
      // only mapped ones carry a direct link.
      if (lineCommentsPosted) {
        for (const lineComment of lineComments) {
          inlineLinks.set(lineComment.ordinal, findings[lineComment.ordinal]?.github.commentUrl ?? null);
        }
      }

      if (postFileCommentsSeparately && fileComments.length > 0 && headSha) {
        let postedFileComments = 0;
        for (const comment of fileComments) {
          try {
            const created = await githubApp.createPullRequestReviewComment(
              config,
              repo.owner,
              repo.name,
              foundPrNumber,
              {
                commit_id: headSha,
                path: comment.path,
                body: comment.body,
                subject_type: 'file',
              },
            );
            postedFileComments += 1;
            inlineLinks.set(comment.ordinal, created.html_url || null);
            const record = findings[comment.ordinal];
            if (record) {
              record.github.reviewId = githubReviewId;
              record.github.commentId = Number(created.id) || null;
              record.github.commentUrl = created.html_url || null;
              record.github.resolutionStatus = 'pending';
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            appendLog(
              logPath,
              `Warning: file comment on ${comment.path} failed — ${message}`,
            );
          }
        }
        appendLog(logPath, `Posted ${postedFileComments} file-level comment(s)`);
        if (postedFileComments > 0) {
          persistFindings('File comment capture');
        }
      } else if (postFileCommentsSeparately && fileComments.length > 0 && !headSha) {
        appendLog(
          logPath,
          `Warning: ${fileComments.length} file comment(s) skipped — head SHA unavailable`,
        );
      }

      const summaryComment = await githubApp.upsertStickyIssueComment(
        config,
        repo.owner,
        repo.name,
        foundPrNumber,
        {
          marker: REVIEW_SUMMARY_COMMENT_MARKER,
          body: postFileCommentsSeparately
            ? formatReviewSummaryMarkdown(successfulOcrResult, inlineLinks)
            : formatReviewMarkdown(successfulOcrResult),
        },
      );
      appendLog(
        logPath,
        `GitHub PR #${foundPrNumber} summary comment ${summaryComment.created ? 'created' : 'updated'}`,
      );
    } else {
      appendLog(logPath, `No matching PR found for branch ${headBranch}, skipping GitHub post`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    githubWarning = `GitHub review post failed: ${message}`;
    appendLog(logPath, `Warning: ${githubWarning}`);
  }

  const tokenUsage = extractOcrTokenUsage(successfulOcrResult);
  if (tokenUsage) {
    appendLog(
      logPath,
      `OCR token usage total: inputTokens=${tokenUsage.inputTokens} outputTokens=${tokenUsage.outputTokens}`,
    );
  }

  // Materialize the autofix plan from the repository's snapshotted settings
  // and eligible findings (plan: required ordering steps 4–5). Never depends
  // on GitHub posting success; batch agents are created server-side when the
  // review-completed event is observed.
  const autofixPlanPath = path.join(job.dataDir, 'agents', job.agentId, 'review-autofix-plan.json');
  try {
    const plan = materializeAutofixPlan({
      repoId: job.repoId,
      repoAutofix: ctx.repo?.autofix,
      findings,
      reviewedSha: headSha,
      baseBranch: job.baseBranch || null,
      headBranch,
      prNumber: foundPrNumber,
    });
    writePlanAtomic(autofixPlanPath, plan);
    if (plan) {
      appendLog(
        logPath,
        `Autofix plan created: ${plan.batches.length} batch(es) from ${findings.length} finding(s)`,
      );
    } else {
      appendLog(logPath, 'Autofix plan not created (disabled or no eligible findings)');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendLog(logPath, `Warning: materializing autofix plan failed — ${message}`);
  }

  const finishedRecord = readAgentRecord(agentsStore, job.agentId);
  // A retry overwrites the previous attempt's check id in startReviewCheck;
  // the preserved conclusion must belong to this run's check, not a stale
  // one from an earlier attempt (which also PATCHed its own terminal state).
  const preservedCheckFields: Partial<AgentReviewMetadata> =
    checkRunId && finishedRecord?.review?.githubCheckRunId === checkRunId
      ? finishedRecord.review.githubCheckConclusion
        ? { githubCheckConclusion: finishedRecord.review.githubCheckConclusion }
        : {}
      : {};

  // When this run created no check run (no PR, lookup/creation failure), keep
  // the previous attempt's check id so an orphaned in_progress run stays
  // reconcilable (retryAgent preserves it for exactly this window); only a
  // successfully created fresh run may replace it.
  const previousCheckFields: Partial<AgentReviewMetadata> =
    checkRunId || !finishedRecord?.review
      ? {}
      : {
          githubCheckRunId: finishedRecord.review.githubCheckRunId ?? null,
          githubCheckHeadSha: finishedRecord.review.githubCheckHeadSha ?? null,
        };

  updateAgentRecord(agentsStore, job.agentId, {
    status: 'completed',
    finishedAt: new Date().toISOString(),
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(githubWarning
      ? {
          result: {
            branch: headBranch,
            baseBranch: job.baseBranch,
            workspaceId: job.workspaceId,
            commitSha: headSha,
            pushed: false,
            filesChanged: 0,
            warning: githubWarning,
            opencodeSuccess: true,
          },
        }
      : {}),
    review: {
      baseBranch: job.baseBranch || null,
      headBranch: headBranch || null,
      background: background || null,
      ocrResultPath: storedPath || undefined,
      prNumber: foundPrNumber ?? null,
      headSha: headSha ?? null,
      githubReviewId,
      githubCheckRunId: checkRunId,
      githubCheckHeadSha: checkRunId ? headSha : null,
      ...previousCheckFields,
      ...preservedCheckFields,
      ...verificationMeta,
    },
  });

  appendLog(logPath, 'Review agent completed successfully');
}
