/**
 * Normalizes GemLatch delegation output, parses code-review findings,
 * redacts all sensitive strings, writes full reports to disk, and produces
 * compact structured summaries safe for ChatGPT context budgets.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  GeminiReviewFinding,
  GeminiReviewResult,
  GeminiTaskRecord,
  GeminiTaskStatus,
  GeminiTestCommandResult
} from '../../shared/gemini-bridge.js';
import { redactSecretText } from '../redaction.js';

export interface GemLatchRawDelegateReport {
  task_id?: string;
  status?: string;
  exit_code?: number;
  summary?: string;
  changed_files?: string[];
  verification?: string | null;
  blockers?: string[];
  questions?: string[];
  risk_points?: string[];
  acceptance_passed?: boolean | null;
  chat_url?: string | null;
  ui_mode?: string | null;
  web_model?: string | null;
  report_path?: string | null;
  web_reply_excerpt?: string | null;
  cross_review?: {
    status?: string;
    verdict?: string | null;
    blocker_count?: number;
    warning_count?: number;
    summary?: string | null;
    review_task_id?: string | null;
    review_report_path?: string | null;
  } | null;
  error?: string | null;
}

const MAX_COMPACT_SUMMARY_CHARS = 1800;

export function redactGeminiText(input: string): string {
  return redactSecretText(input);
}

export function mapGemLatchExitCodeToStatus(exitCode: number | null, rawStatus?: string): GeminiTaskStatus {
  if (rawStatus === 'timed_out' || exitCode === 5) return 'timeout';
  if (rawStatus === 'cancelled' || exitCode === 6) return 'cancelled';
  if (exitCode === 0 && (rawStatus === 'completed' || !rawStatus)) return 'completed';
  if (exitCode === 10 || exitCode === 12) return 'interrupted';
  return 'failed';
}

export function parseGemLatchJsonOutput(stdout: string): GemLatchRawDelegateReport | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as GemLatchRawDelegateReport;
  } catch {
    // Fallback: locate the last JSON object block in stdout if logs preceded it.
    const lastBrace = trimmed.lastIndexOf('}');
    const firstBrace = trimmed.indexOf('{');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as GemLatchRawDelegateReport;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function parseStructuredReview(
  rawText: string,
  crossReview?: GemLatchRawDelegateReport['cross_review']
): GeminiReviewResult {
  const sanitized = redactGeminiText(rawText);
  if (crossReview && crossReview.verdict) {
    const verdict = normalizeVerdict(crossReview.verdict);
    return {
      verdict,
      blocker_count: crossReview.blocker_count ?? 0,
      warning_count: crossReview.warning_count ?? 0,
      nit_count: 0,
      summary: redactGeminiText(crossReview.summary ?? sanitized).slice(0, MAX_COMPACT_SUMMARY_CHARS),
      findings: extractFindings(sanitized),
      review_task_id: crossReview.review_task_id ?? null,
      review_report_path: crossReview.review_report_path ?? null
    };
  }

  const findings = extractFindings(sanitized);
  const blockerCount = findings.filter((f) => f.severity === 'blocker').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;
  const nitCount = findings.filter((f) => f.severity === 'nit').length;

  let verdict: GeminiReviewResult['verdict'] = 'NEEDS_REVIEW';
  if (/\bCHANGES_REQUESTED\b/i.test(sanitized) || blockerCount > 0) {
    verdict = 'CHANGES_REQUESTED';
  } else if (/\bAPPROVE(?:D)?\b/i.test(sanitized)) {
    verdict = 'APPROVE';
  }

  return {
    verdict,
    blocker_count: blockerCount,
    warning_count: warningCount,
    nit_count: nitCount,
    summary: sanitized.slice(0, MAX_COMPACT_SUMMARY_CHARS),
    findings
  };
}

function normalizeVerdict(raw: string): GeminiReviewResult['verdict'] {
  const upper = raw.trim().toUpperCase();
  if (upper.includes('CHANGES_REQUESTED') || upper.includes('REJECT')) return 'CHANGES_REQUESTED';
  if (upper.includes('APPROVE')) return 'APPROVE';
  if (upper.includes('SKIP')) return 'SKIPPED';
  return 'NEEDS_REVIEW';
}

function extractFindings(text: string): GeminiReviewFinding[] {
  const findings: GeminiReviewFinding[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:[-*+•\d.)\s]*)?(?:\[?BLOCKER\]?|SEVERITY:\s*BLOCKER)/i.test(trimmed)) {
      findings.push({ severity: 'blocker', text: trimmed.slice(0, 400) });
    } else if (/^(?:[-*+•\d.)\s]*)?(?:\[?WARNING\]?|SEVERITY:\s*WARNING)/i.test(trimmed)) {
      findings.push({ severity: 'warning', text: trimmed.slice(0, 400) });
    } else if (/^(?:[-*+•\d.)\s]*)?(?:\[?NIT\]?|SEVERITY:\s*NIT)/i.test(trimmed)) {
      findings.push({ severity: 'nit', text: trimmed.slice(0, 400) });
    }
    if (findings.length >= 50) break;
  }
  return findings;
}

export interface PersistTaskReportInput {
  reportsDir: string;
  record: GeminiTaskRecord;
  rawStdout: string;
  rawStderr: string;
  rawReport: GemLatchRawDelegateReport | null;
  gitDiff: string;
  testResults: GeminiTestCommandResult[];
}

export async function persistFullTaskReport(input: PersistTaskReportInput): Promise<{ reportPath: string; markdownPath: string }> {
  const taskDir = path.join(input.reportsDir, input.record.task_id);
  await fs.mkdir(taskDir, { recursive: true });

  const reportPath = path.join(taskDir, 'report.json');
  const markdownPath = path.join(taskDir, 'report.md');

  const safePayload = {
    task: input.record,
    upstream_report: input.rawReport ? JSON.parse(redactGeminiText(JSON.stringify(input.rawReport))) : null,
    git_diff: redactGeminiText(input.gitDiff),
    test_results: input.testResults.map((t) => ({
      ...t,
      output_excerpt: redactGeminiText(t.output_excerpt)
    })),
    stdout: redactGeminiText(input.rawStdout),
    stderr: redactGeminiText(input.rawStderr)
  };

  await fs.writeFile(reportPath, JSON.stringify(safePayload, null, 2), 'utf8');

  const mdLines = [
    `# Gemini Bridge Task Report: ${input.record.task_id}`,
    '',
    `- **Status**: ${input.record.status}`,
    `- **Mode**: ${input.record.mode}`,
    `- **Collaboration Mode**: ${input.record.collaboration_mode}`,
    `- **Workspace**: ${input.record.workspace}`,
    ...(input.record.worktree_path ? [`- **Isolated Worktree**: ${input.record.worktree_path}`] : []),
    `- **Created**: ${input.record.created_at}`,
    `- **Finished**: ${input.record.finished_at ?? 'N/A'}`,
    `- **Duration (ms)**: ${input.record.duration_ms ?? 'N/A'}`,
    `- **Verified Locally**: ${input.record.verified_locally}`,
    ...(input.record.error ? [`- **Error**: ${redactGeminiText(input.record.error)}`] : []),
    '',
    '## Summary',
    '',
    redactGeminiText(input.record.summary ?? '(no summary)'),
    '',
    '## Changed Files',
    '',
    input.record.changed_files.length > 0
      ? input.record.changed_files.map((f) => `- \`${f}\``).join('\n')
      : '_None_',
    '',
    '## Test Results',
    '',
    input.testResults.length > 0
      ? input.testResults
          .map((t) => `- \`${t.command}\` (${t.source}): **${t.passed ? 'PASS' : 'FAIL'}** (exit=${t.exit_code}, ${t.duration_ms}ms)`)
          .join('\n')
      : '_None_'
  ];

  if (input.record.review_result) {
    mdLines.push(
      '',
      '## Review Result',
      '',
      `- **Verdict**: ${input.record.review_result.verdict}`,
      `- **Blockers**: ${input.record.review_result.blocker_count}, **Warnings**: ${input.record.review_result.warning_count}, **Nits**: ${input.record.review_result.nit_count}`,
      '',
      redactGeminiText(input.record.review_result.summary)
    );
  }

  if (input.gitDiff.trim()) {
    mdLines.push('', '## Git Diff', '', '```diff', redactGeminiText(input.gitDiff).slice(0, 65_536), '```');
  }

  await fs.writeFile(markdownPath, mdLines.join('\n'), 'utf8');
  return { reportPath, markdownPath };
}

/** Builds a compact, context-friendly summary payload returned to ChatGPT MCP tools. */
export function buildCompactTaskResult(record: GeminiTaskRecord): Record<string, unknown> {
  return {
    task_id: record.task_id,
    provider: record.provider,
    collaboration_mode: record.collaboration_mode,
    workspace: record.workspace,
    ...(record.worktree_path ? { worktree_path: record.worktree_path } : {}),
    mode: record.mode,
    status: record.status,
    phase: record.phase,
    created_at: record.created_at,
    started_at: record.started_at,
    finished_at: record.finished_at,
    duration_ms: record.duration_ms,
    verified_locally: record.verified_locally,
    summary: record.summary ? redactGeminiText(record.summary).slice(0, MAX_COMPACT_SUMMARY_CHARS) : null,
    changed_files: record.changed_files.slice(0, 100),
    diff_stat: record.diff_stat ? redactGeminiText(record.diff_stat).slice(0, 1000) : null,
    test_results: record.test_results.map((t) => ({
      command: t.command,
      passed: t.passed,
      exit_code: t.exit_code,
      timed_out: t.timed_out,
      duration_ms: t.duration_ms,
      source: t.source
    })),
    review_result: record.review_result
      ? {
          verdict: record.review_result.verdict,
          blocker_count: record.review_result.blocker_count,
          warning_count: record.review_result.warning_count,
          nit_count: record.review_result.nit_count,
          summary: redactGeminiText(record.review_result.summary).slice(0, 1000),
          findings: record.review_result.findings.slice(0, 20)
        }
      : null,
    report_path: record.report_path,
    error: record.error ? redactGeminiText(record.error).slice(0, 600) : null,
    cancel_info: record.cancel_info
  };
}
