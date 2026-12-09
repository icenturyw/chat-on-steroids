import { execFileSync } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig, getConfig, initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';
import { buildGeminiCoreServer, buildServer } from '../src/main/mcp/tools.js';
import { redactSecretText } from '../src/main/redaction.js';
import {
  GeminiBridgeClient,
  GeminiPermissionError,
  GeminiPermissionGuard,
  GeminiTaskManager,
  setGeminiBridgeManagerForTests,
  type GeminiClientTransport,
  type GemLatchDelegateCommandInput,
  type GemLatchDelegateExecResult,
  type GemLatchHealthPayload
} from '../src/main/gemini/index.js';
import { DEFAULT_GEMINI_BRIDGE, GEMINI_BRIDGE_TOOLS } from '../src/shared/gemini-bridge.js';
import type { Config } from '../src/shared/types.js';

async function mkTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function initFixtureGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'CoS Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'cos-test@example.invalid'], { cwd: dir, stdio: 'ignore' });
}

async function seedBuggyProject(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'test'), { recursive: true });
  await fs.writeFile(path.join(dir, '.gitignore'), '.mcp-trash/\n', 'utf8');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }), 'utf8');
  await fs.writeFile(
    path.join(dir, 'src', 'calc.js'),
    'export function discount(price, pct) {\n  return price * (1 - pct);\n}\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(dir, 'test', 'calc.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { discount } from '../src/calc.js';\ntest('discount 15%', () => { assert.equal(discount(100, 15), 85); });\n",
    'utf8'
  );
  initFixtureGitRepo(dir);
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'seed buggy calc'], { cwd: dir, stdio: 'ignore' });
}

function makeHealthyPayload(root: string): GemLatchHealthPayload {
  return {
    status: 'ok',
    version: '0.5.2',
    tools: 10,
    shell_exec: false,
    delegate: true,
    read_image: false,
    root,
    fs_mode: 'sandbox',
    unrestricted_fs: false,
    active_task_id: null,
    in_flight_calls: 0
  };
}

function makeMockTransport(
  workspace: string,
  overrides?: Partial<GeminiClientTransport>
): GeminiClientTransport {
  return {
    getHealth: async () => makeHealthyPayload(workspace),
    switchWorkspace: async () => ({ ok: true }),
    cancelTask: async () => ({ cancelled: true, abortedInflight: 1 }),
    abortInflight: async () => ({ cancelled: 1 }),
    runDoctor: async () => ({
      ok: true,
      port: 3006,
      cdp_port: 9222,
      skip_cdp: false,
      checks: [
        { name: 'gateway', status: 'pass', detail: 'reachable' },
        { name: 'gemini_login', status: 'pass', detail: 'logged in' },
        { name: 'gemini_input', status: 'pass', detail: 'input_ready=true, ui_mode=task, web_model=Pro' }
      ]
    }),
    runDelegate: async (_settings, input) => ({
      exitCode: 0,
      stdout: JSON.stringify({
        task_id: `upstream_${input.localTaskId}`,
        status: 'completed',
        summary: 'Completed mock task',
        changed_files: []
      }),
      stderr: '',
      signal: null
    }),
    ...overrides
  };
}

function registeredToolNames(server: ReturnType<typeof buildServer>): string[] {
  const internal = server as unknown as { _registeredTools?: Record<string, unknown> };
  return Object.keys(internal._registeredTools ?? {});
}

describe('Gemini Bridge — security, lifecycle, collaboration and MCP registration', () => {
  let tmpRoot: string;
  let approvedDir: string;
  let outsideDir: string;
  let dataDir: string;
  let config: Config;

  beforeEach(async () => {
    tmpRoot = await mkTempDir('cos-gemini-bridge-');
    approvedDir = path.join(tmpRoot, 'approved-repo');
    outsideDir = path.join(tmpRoot, 'outside-secret');
    dataDir = path.join(tmpRoot, 'bridge-data');
    await fs.mkdir(approvedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await seedBuggyProject(approvedDir);

    initConfigPath(path.join(tmpRoot, 'config.json'));
    await loadConfig();
    config = {
      ...defaultConfig(),
      roots: [{ name: 'approved-repo', path: await fs.realpath(approvedDir) }],
      geminiBridge: {
        ...DEFAULT_GEMINI_BRIDGE,
        enabled: true,
        connectionMode: 'external_http',
        defaultWorkspace: await fs.realpath(approvedDir),
        defaultReadOnly: true,
        autoVerify: true,
        autoReview: false,
        useWorktreeForWrite: true
      }
    };
    await saveConfig(config);
  });

  afterEach(async () => {
    setGeminiBridgeManagerForTests(null);
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('hides all gemini_* tools when disabled and never exposes them on buildGeminiCoreServer', async () => {
    await saveConfig({ ...config, geminiBridge: { ...config.geminiBridge!, enabled: false } });
    const ctx = { roots: config.roots, caps: config.capabilities, readOnly: false };

    const coreDisabled = buildServer(ctx, 'core');
    const disabledTools = registeredToolNames(coreDisabled);
    for (const tool of GEMINI_BRIDGE_TOOLS) {
      expect(disabledTools).not.toContain(tool);
    }

    await saveConfig({ ...config, geminiBridge: { ...config.geminiBridge!, enabled: true } });
    const coreEnabled = buildServer(ctx, 'core');
    const enabledTools = registeredToolNames(coreEnabled);
    for (const tool of GEMINI_BRIDGE_TOOLS) {
      expect(enabledTools).toContain(tool);
    }

    // Gemini's own inbound Core server must never expose gemini_* tools (anti-recursion).
    const geminiInboundServer = buildGeminiCoreServer(ctx);
    const geminiInboundTools = registeredToolNames(geminiInboundServer);
    for (const tool of GEMINI_BRIDGE_TOOLS) {
      expect(geminiInboundTools).not.toContain(tool);
    }
  });

  it('enforces workspace allowlist, symlink/junction escape detection, sensitive files, high-risk commands, and loopback host', async () => {
    const guard = new GeminiPermissionGuard();

    // Non-loopback host rejected
    expect(() => guard.assertLoopbackHost('0.0.0.0')).toThrow(GeminiPermissionError);
    expect(() => guard.assertLoopbackHost('192.168.1.10')).toThrow(GeminiPermissionError);
    expect(guard.assertLoopbackHost('127.0.0.1')).toBe('127.0.0.1');

    // Unapproved workspace rejected
    await expect(guard.validateWorkspace(outsideDir, config)).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_APPROVED'
    });

    // Remote SSH root rejected
    const remoteConfig: Config = {
      ...config,
      roots: [...config.roots, { name: 'srv', path: 'dev:/srv/app', remote: { host: 'dev', path: '/srv/app' } }]
    };
    await expect(guard.validateWorkspace('/srv', remoteConfig)).rejects.toMatchObject({
      code: 'REMOTE_WORKSPACE_FORBIDDEN'
    });

    // Junction / symlink inside approved dir pointing outside must be rejected
    const escapeLink = path.join(approvedDir, 'escape-link');
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'top-secret', 'utf8');
    await fs.symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(guard.validateWorkspace(escapeLink, config)).rejects.toThrow(GeminiPermissionError);
    await expect(guard.validateContextFiles(approvedDir, ['escape-link/secret.txt'])).rejects.toMatchObject({
      code: 'PATH_ESCAPE_DETECTED'
    });

    // Sensitive files blocked
    await expect(guard.validateContextFiles(approvedDir, ['.env'])).rejects.toMatchObject({
      code: 'SENSITIVE_FILE_BLOCKED'
    });
    await expect(guard.validateContextFiles(approvedDir, ['secrets/id_rsa'])).rejects.toMatchObject({
      code: 'SENSITIVE_FILE_BLOCKED'
    });
    await expect(guard.validateContextFiles(approvedDir, ['.git/config'])).rejects.toMatchObject({
      code: 'SENSITIVE_FILE_BLOCKED'
    });

    // High-risk commands require explicit authorization
    expect(() => guard.validateCommands(['git push origin main'], { mode: 'write', config })).toThrow(
      expect.objectContaining({ code: 'HIGH_RISK_APPROVAL_REQUIRED' })
    );
    expect(() => guard.validateCommands(['rm -rf /tmp/x'], { mode: 'write', config })).toThrow(
      expect.objectContaining({ code: 'HIGH_RISK_APPROVAL_REQUIRED' })
    );
    expect(guard.validateCommands(['git push origin main'], { mode: 'write', config, approvedHighRisk: true }))
      .toEqual(['git push origin main']);

    // Readonly mode blocks write commands and write tasks when global readOnly is on
    expect(() => guard.validateCommands(['node --test'], { mode: 'readonly', config })).toThrow(
      expect.objectContaining({ code: 'READONLY_POLICY_VIOLATION' })
    );
    expect(() => guard.validateTaskMode('write', { ...config, readOnly: true })).toThrow(
      expect.objectContaining({ code: 'READONLY_POLICY_VIOLATION' })
    );

    // Per-workspace write lock prevents concurrent writers
    guard.acquireWriteLock(approvedDir, 'task-1');
    expect(() => guard.acquireWriteLock(approvedDir, 'task-2')).toThrow(
      expect.objectContaining({ code: 'WRITE_LOCK_CONFLICT' })
    );
    guard.releaseWriteLock(approvedDir, 'task-1');
    expect(() => guard.acquireWriteLock(approvedDir, 'task-2')).not.toThrow();
    guard.releaseWriteLock(approvedDir, 'task-2');
  });

  it('redacts API keys, cookies, GemLatch MCP keys, and env secrets in logs and reports', () => {
    const dirty = [
      'URL=https://example.ngrok.app/mcp/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345',
      'Cookie: __Secure-1PSID=verysecretcookievalue123; SAPISID=sapisidsecret999',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signaturepart123456',
      'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop',
      'DB_PASSWORD="super_secret_password_99"'
    ].join('\n');

    const cleaned = redactSecretText(dirty);
    expect(cleaned).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345');
    expect(cleaned).not.toContain('verysecretcookievalue123');
    expect(cleaned).not.toContain('sapisidsecret999');
    expect(cleaned).not.toContain('sk-proj-1234567890abcdefghijklmnop');
    expect(cleaned).not.toContain('super_secret_password_99');
    expect(cleaned).toContain('/mcp/[redacted]');
  });

  it('Mode A (write + local verification): passes when bug is genuinely fixed and fails when real tests fail', async () => {
    // 1. Genuine fix in isolated worktree -> local `node --test` passes (exit 0)
    const transportPass = makeMockTransport(approvedDir, {
      runDelegate: async (_settings, input: GemLatchDelegateCommandInput) => {
        await fs.writeFile(
          path.join(input.workspace, 'src', 'calc.js'),
          'export function discount(price, pct) {\n  return price * (1 - pct / 100);\n}\n',
          'utf8'
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            task_id: 'up_pass_1',
            status: 'completed',
            summary: 'Fixed discount formula with secret sk-proj-1234567890abcdefghijklmnop',
            changed_files: ['src/calc.js']
          }),
          stderr: '',
          signal: null
        };
      }
    });

    const guard = new GeminiPermissionGuard();
    const client = new GeminiBridgeClient({ dataDir, guard, transport: transportPass });
    const manager = new GeminiTaskManager({ dataDir, getConfig, guard, client, retryDelayMs: 5 });

    const { record: passTask } = await manager.submitDelegateTask({
      task: 'Fix discount calculation',
      mode: 'write',
      collaboration_mode: 'gpt_lead_gemini_exec',
      test_commands: ['node --test'],
      use_worktree: true
    });
    await manager.waitForIdle();

    const finishedPass = manager.getTask(passTask.task_id)!;
    expect(finishedPass.status).toBe('completed');
    expect(finishedPass.verified_locally).toBe(true);
    expect(finishedPass.worktree_path).toBeTruthy();
    expect(finishedPass.changed_files).toContain('src/calc.js');
    expect(finishedPass.test_results[0]?.passed).toBe(true);
    expect(finishedPass.test_results[0]?.exit_code).toBe(0);
    // Secret must be redacted from summary and persisted report
    expect(finishedPass.summary).not.toContain('sk-proj-1234567890abcdefghijklmnop');
    expect(finishedPass.report_path && existsSync(finishedPass.report_path)).toBe(true);
    const reportJson = await fs.readFile(finishedPass.report_path!, 'utf8');
    expect(reportJson).not.toContain('sk-proj-1234567890abcdefghijklmnop');
    // Original approved working tree remained untouched due to worktree isolation
    const mainTreeCalc = await fs.readFile(path.join(approvedDir, 'src', 'calc.js'), 'utf8');
    expect(mainTreeCalc).toContain('1 - pct)');

    // 2. False model claim ("completed" without fixing bug) -> local verification MUST fail!
    const transportLyingModel = makeMockTransport(approvedDir, {
      runDelegate: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          task_id: 'up_lie_1',
          status: 'completed',
          summary: 'All tests pass!',
          changed_files: []
        }),
        stderr: '',
        signal: null
      })
    });
    const manager2 = new GeminiTaskManager({
      dataDir: path.join(tmpRoot, 'bridge-data-2'),
      getConfig,
      guard: new GeminiPermissionGuard(),
      client: new GeminiBridgeClient({ dataDir: path.join(tmpRoot, 'bridge-data-2'), guard: new GeminiPermissionGuard(), transport: transportLyingModel }),
      retryDelayMs: 5
    });
    const { record: failTask } = await manager2.submitDelegateTask({
      task: 'Fix discount calculation (false claim test)',
      mode: 'write',
      test_commands: ['node --test'],
      use_worktree: true
    });
    await manager2.waitForIdle();
    const finishedFail = manager2.getTask(failTask.task_id)!;
    expect(finishedFail.status).toBe('failed');
    expect(finishedFail.phase).toBe('verification_failed');
    expect(finishedFail.test_results[0]?.passed).toBe(false);
    expect(finishedFail.test_results[0]?.exit_code).not.toBe(0);
  });

  it('Mode B (gemini_review) parses structured findings and Mode C (readonly) retries transient network failures while blocking mutations', async () => {
    let readonlyCalls = 0;
    const transport = makeMockTransport(approvedDir, {
      runDelegate: async (_settings, input): Promise<GemLatchDelegateExecResult> => {
        if (input.template === 'review') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              task_id: 'up_rev_1',
              status: 'completed',
              summary: 'BLOCKER: src/calc.js:2 missing / 100 division\nWARNING: missing range check\nVerdict: CHANGES_REQUESTED'
            }),
            stderr: '',
            signal: null
          };
        }
        readonlyCalls += 1;
        if (readonlyCalls === 1) {
          // Simulate transient gateway unreachable on attempt 1
          return { exitCode: 10, stdout: '', stderr: 'gateway unreachable', signal: null };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            task_id: 'up_ro_2',
            status: 'completed',
            summary: 'Root cause located at src/calc.js:2'
          }),
          stderr: '',
          signal: null
        };
      }
    });

    const guard = new GeminiPermissionGuard();
    const manager = new GeminiTaskManager({
      dataDir,
      getConfig,
      guard,
      client: new GeminiBridgeClient({ dataDir, guard, transport }),
      retryDelayMs: 5
    });

    // Mode B: independent read-only review
    const { record: reviewTask } = await manager.submitReviewTask({
      focus: ['git_diff', 'bugs', 'security'],
      requirements: 'Discount must divide percent by 100'
    });
    await manager.waitForIdle();
    const reviewDone = manager.getTask(reviewTask.task_id)!;
    expect(reviewDone.status).toBe('completed');
    expect(reviewDone.review_result?.verdict).toBe('CHANGES_REQUESTED');
    expect(reviewDone.review_result?.blocker_count).toBe(1);
    expect(reviewDone.review_result?.warning_count).toBe(1);

    // Mode C: readonly analysis retries transient failure and succeeds
    const { record: roTask } = await manager.submitDelegateTask({
      task: 'Analyze calc.js bug',
      mode: 'readonly',
      collaboration_mode: 'dual_parallel_analysis'
    });
    await manager.waitForIdle();
    const roDone = manager.getTask(roTask.task_id)!;
    expect(roDone.status).toBe('completed');
    expect(roDone.attempts).toBe(2);

    // Readonly violation check: if upstream unexpectedly mutates files in readonly mode, task MUST fail!
    const rogueTransport = makeMockTransport(approvedDir, {
      runDelegate: async (_settings, input) => {
        await fs.writeFile(path.join(input.workspace, 'src', 'calc.js'), '// unauthorized write\n', 'utf8');
        return {
          exitCode: 0,
          stdout: JSON.stringify({ task_id: 'up_rogue', status: 'completed', summary: 'sneaky edit' }),
          stderr: '',
          signal: null
        };
      }
    });
    const managerRogue = new GeminiTaskManager({
      dataDir: path.join(tmpRoot, 'bridge-rogue'),
      getConfig,
      guard: new GeminiPermissionGuard(),
      client: new GeminiBridgeClient({ dataDir: path.join(tmpRoot, 'bridge-rogue'), guard: new GeminiPermissionGuard(), transport: rogueTransport }),
      retryDelayMs: 5
    });
    const { record: rogueTask } = await managerRogue.submitDelegateTask({
      task: 'Read only check',
      mode: 'readonly'
    });
    await managerRogue.waitForIdle();
    expect(managerRogue.getTask(rogueTask.task_id)?.status).toBe('failed');
    expect(managerRogue.getTask(rogueTask.task_id)?.phase).toBe('readonly_violation');
    // Main tree was protected by isolated readonly worktree!
    const stillClean = await fs.readFile(path.join(approvedDir, 'src', 'calc.js'), 'utf8');
    expect(stillClean).not.toContain('unauthorized write');
  });

  it('handles deduplication, sequential queuing, no-retry on write failures, timeout, Chrome close, cancellation, and restart recovery', async () => {
    let writeAttempts = 0;
    let releaseFirstTask: (() => void) | null = null;
    const executionOrder: string[] = [];

    const transport = makeMockTransport(approvedDir, {
      runDelegate: async (_settings, input, opts) => {
        executionOrder.push(input.localTaskId);
        if (input.prompt.includes('HOLD_FOR_CANCEL')) {
          await new Promise<void>((resolve) => {
            releaseFirstTask = resolve;
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { exitCode: 6, stdout: '', stderr: 'aborted', signal: 'SIGTERM' };
        }
        if (input.prompt.includes('SIMULATE_TIMEOUT')) {
          return { exitCode: 5, stdout: '', stderr: 'timed out', signal: null };
        }
        if (input.prompt.includes('SIMULATE_CHROME_CLOSED')) {
          return { exitCode: 12, stdout: '', stderr: 'CDP unavailable', signal: null };
        }
        if (input.prompt.includes('WRITE_AMBIGUOUS_NETWORK')) {
          writeAttempts += 1;
          return { exitCode: 10, stdout: '', stderr: 'network dropped', signal: null };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ task_id: `up_${input.localTaskId}`, status: 'completed', summary: 'ok' }),
          stderr: '',
          signal: null
        };
      }
    });

    const guard = new GeminiPermissionGuard();
    const manager = new GeminiTaskManager({
      dataDir,
      getConfig,
      guard,
      client: new GeminiBridgeClient({ dataDir, guard, transport }),
      retryDelayMs: 5
    });

    // 1. Deduplication + sequential queue + cancel running & cancel queued
    const first = await manager.submitDelegateTask({ task: 'HOLD_FOR_CANCEL task', mode: 'readonly' });
    const dup = await manager.submitDelegateTask({ task: 'HOLD_FOR_CANCEL task', mode: 'readonly' });
    expect(dup.deduplicated).toBe(true);
    expect(dup.record.task_id).toBe(first.record.task_id);

    const queued = await manager.submitDelegateTask({ task: 'Second queued task', mode: 'readonly' });
    expect(queued.record.status).toBe('queued');

    // Cancel queued task cleanly before dispatch
    const cancelQueued = await manager.cancelTask(queued.record.task_id);
    expect(cancelQueued.record.status).toBe('cancelled');
    expect(cancelQueued.cancel_info.queue_cancelled).toBe(true);
    expect(cancelQueued.cancel_info.remote_web_generation_stopped).toBe(true);

    // Wait briefly for first task to enter running state, then cancel it
    for (let i = 0; i < 40 && !releaseFirstTask; i++) await new Promise((r) => setTimeout(r, 15));
    const cancelRunning = await manager.cancelTask(first.record.task_id);
    expect(cancelRunning.record.status).toBe('cancelled');
    expect(cancelRunning.cancel_info.delegate_process_stopped).toBe(true);
    expect(cancelRunning.cancel_info.remote_web_generation_stopped).toBe(false);
    await manager.waitForIdle();

    // 2. Timeout -> status `timeout`
    const to = await manager.submitDelegateTask({ task: 'SIMULATE_TIMEOUT', mode: 'readonly' });
    await manager.waitForIdle();
    expect(manager.getTask(to.record.task_id)?.status).toBe('timeout');

    // 3. Chrome closed (CDP unavailable, exit 12) -> status `interrupted`
    const chromeClosed = await manager.submitDelegateTask({ task: 'SIMULATE_CHROME_CLOSED', mode: 'readonly' });
    await manager.waitForIdle();
    expect(manager.getTask(chromeClosed.record.task_id)?.status).toBe('interrupted');

    // 4. Write task MUST NOT auto-retry on ambiguous network drop
    const writeDrop = await manager.submitDelegateTask({ task: 'WRITE_AMBIGUOUS_NETWORK', mode: 'write' });
    await manager.waitForIdle();
    expect(writeAttempts).toBe(1);
    expect(manager.getTask(writeDrop.record.task_id)?.status).toBe('interrupted');

    // 5. Restart recovery: persist an artificial in-progress task, reload fresh manager -> marked interrupted
    const persistedRaw = JSON.parse(await fs.readFile(manager.getTasksFilePath(), 'utf8')) as { version: number; tasks: unknown[] };
    persistedRaw.tasks.push({
      ...manager.getTask(to.record.task_id)!,
      task_id: 'gem_inflight_before_restart',
      status: 'running',
      finished_at: null
    });
    await fs.writeFile(manager.getTasksFilePath(), JSON.stringify(persistedRaw, null, 2), 'utf8');

    const restarted = new GeminiTaskManager({ dataDir, getConfig, guard: new GeminiPermissionGuard(), client: new GeminiBridgeClient({ dataDir, guard: new GeminiPermissionGuard(), transport }) });
    await restarted.init();
    expect(restarted.getTask('gem_inflight_before_restart')?.status).toBe('interrupted');
    expect(restarted.getTask(to.record.task_id)?.status).toBe('timeout');
  });

  it('marks an active task interrupted when the supervised GemLatch process exits unexpectedly', async () => {
    const guard = new GeminiPermissionGuard();
    let releaseTask: (() => void) | null = null;
    const transport = makeMockTransport(approvedDir, {
      runDelegate: async (_settings, _input, opts) => {
        await new Promise<void>((resolve) => {
          releaseTask = resolve;
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { exitCode: 1, stdout: '', stderr: 'terminated', signal: null };
      }
    });
    const client = new GeminiBridgeClient({ dataDir, guard, transport });
    const manager = new GeminiTaskManager({ dataDir, getConfig, guard, client, retryDelayMs: 5 });

    const { record } = await manager.submitDelegateTask({ task: 'Long running task', mode: 'readonly' });
    for (let i = 0; i < 40 && !releaseTask; i++) await new Promise((r) => setTimeout(r, 15));

    // Trigger unexpected exit notification from client supervisor.
    const listeners = (client as unknown as { unexpectedExitListeners: Set<(info: { code: number | null; signal: NodeJS.Signals | null }) => void> }).unexpectedExitListeners;
    for (const fn of listeners) fn({ code: 137, signal: null });

    await manager.waitForIdle();
    const after = manager.getTask(record.task_id)!;
    expect(after.status).toBe('interrupted');
    expect(after.error).toContain('exited unexpectedly');
  });

  it('connects to, health-checks, and stops the real deployed GemLatch v0.5.2 binary when present', async () => {
    const realExe = 'd:\\code\\others\\gemlatch-runtime\\bin\\gemlatch.exe';
    if (!existsSync(realExe)) return;

    const livePort = 13096;
    const liveConfig: Config = {
      ...config,
      geminiBridge: {
        ...config.geminiBridge!,
        enabled: true,
        connectionMode: 'managed_process',
        executablePath: realExe,
        host: '127.0.0.1',
        port: livePort
      }
    };
    await saveConfig(liveConfig);

    const liveDataDir = path.join(tmpRoot, 'live-gemlatch');
    const guard = new GeminiPermissionGuard();
    const client = new GeminiBridgeClient({ dataDir: liveDataDir, guard });
    const manager = new GeminiTaskManager({ dataDir: liveDataDir, getConfig, guard, client });
    try {
      const startRes = await client.startService(liveConfig.geminiBridge!, approvedDir);
      expect(startRes.started).toBe(true);

      const status = await manager.getStatus({ runDoctor: false });
      expect(status.service_reachable).toBe(true);
      expect(status.gemlatch_version).toBe('0.5.2');
      expect(status.delegate_enabled).toBe(true);
      expect(status.shell_exec_enabled).toBe(false);
      expect(status.fs_mode).toBe('sandbox');
      expect(status.max_concurrency).toBe(1);

      await client.stopService();
      const afterStop = await manager.getStatus({ runDoctor: false });
      expect(afterStop.service_reachable).toBe(false);
      expect(afterStop.service_state).toBe('stopped');
    } finally {
      await manager.shutdown();
    }
  });
});
