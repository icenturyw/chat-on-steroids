/**
 * Client & process supervisor for the standalone GemLatch service.
 *
 * Strictly communicates over loopback HTTP (`127.0.0.1` / `localhost`) and
 * GemLatch's public CLI subcommands (`delegate`, `doctor`), never copying or
 * linking any GPL-3.0 source code into Chat On Steroids.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  GeminiBridgeSettings,
  GeminiDoctorCheck,
  GeminiServiceState
} from '../../shared/gemini-bridge.js';
import { redactSecretText } from '../redaction.js';
import { logInfo, logWarn } from '../logger.js';
import { GeminiPermissionGuard } from './permission-guard.js';

export interface GemLatchHealthPayload {
  status: string;
  version: string;
  tools: number;
  shell_exec: boolean;
  delegate: boolean;
  read_image?: boolean;
  root: string;
  fs_mode: string;
  unrestricted_fs?: boolean;
  active_task_id: string | null;
  in_flight_calls: number;
}

export interface GemLatchDoctorPayload {
  ok: boolean;
  port: number;
  cdp_port: number;
  skip_cdp: boolean;
  checks: GeminiDoctorCheck[];
  cdp?: {
    ok: boolean;
    gemini_tab_found?: boolean;
    error?: string | null;
    probe?: {
      url?: string;
      logged_in?: boolean;
      input_ready?: boolean;
      ui_mode?: string | null;
      web_model?: string | null;
    } | null;
  } | null;
  next_steps?: string[];
}

export interface GemLatchDelegateCommandInput {
  localTaskId: string;
  prompt: string;
  workspace: string;
  template: 'recon' | 'build' | 'test' | 'review';
  constraints: string[];
  acceptanceCriteria: string[];
  acceptanceCommands: string[];
  contextFiles: string[];
  timeoutSeconds: number;
  crossReview: boolean;
  failOnReviewBlocker?: boolean;
  uiMode?: string;
  webModel?: string;
  mention?: string;
  reportPathOverride?: string;
}

export interface GemLatchDelegateExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  spawnError?: string;
}

export interface GeminiClientTransport {
  getHealth(settings: GeminiBridgeSettings): Promise<GemLatchHealthPayload>;
  switchWorkspace(settings: GeminiBridgeSettings, workspace: string): Promise<{ ok: boolean; error?: string }>;
  cancelTask(settings: GeminiBridgeSettings, upstreamTaskId: string, abortInflight: boolean): Promise<{ cancelled: boolean; abortedInflight: number; error?: string }>;
  abortInflight(settings: GeminiBridgeSettings): Promise<{ cancelled: number }>;
  runDoctor(settings: GeminiBridgeSettings, skipCdp?: boolean): Promise<GemLatchDoctorPayload | null>;
  runDelegate(
    settings: GeminiBridgeSettings,
    input: GemLatchDelegateCommandInput,
    options?: { signal?: AbortSignal; onSpawned?: (pid: number | null) => void }
  ): Promise<GemLatchDelegateExecResult>;
}

const DEFAULT_MANAGED_ALLOWLIST_TOML = `max_timeout_ms = 18000
max_response_bytes = 98304
allow_shell_exec = false
enable_delegate = true
allow_unrestricted_fs = false
allow_read_image = false

[presets.git_readonly]
read_only = true
program = "git"
default_args = ["status", "--short"]
allowed_subcommands = ["status", "diff", "log", "branch"]

[presets.node_test]
read_only = false
program = "node"
fixed_args = ["--test"]
allow_extra_args = true
allowed_arg_pattern = "^[a-zA-Z0-9_./\\\\\\\\-]+$"
`;

export class GeminiBridgeClient {
  private readonly guard: GeminiPermissionGuard;
  private readonly dataDir: string;
  private readonly transport: GeminiClientTransport;
  private child: ChildProcess | null = null;
  private serviceState: GeminiServiceState = 'stopped';
  private lastError: string | null = null;
  private intentionalStop = false;
  private readonly unexpectedExitListeners = new Set<(info: { code: number | null; signal: NodeJS.Signals | null }) => void>();

  constructor(options: {
    dataDir: string;
    guard: GeminiPermissionGuard;
    transport?: GeminiClientTransport;
  }) {
    this.dataDir = options.dataDir;
    this.guard = options.guard;
    this.transport = options.transport ?? this.createDefaultTransport();
  }

  getLogDir(): string {
    return path.join(this.dataDir, 'logs');
  }

  getLogFilePath(): string {
    return path.join(this.getLogDir(), 'gemlatch.log');
  }

  getServiceState(): GeminiServiceState {
    return this.serviceState;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  onUnexpectedExit(listener: (info: { code: number | null; signal: NodeJS.Signals | null }) => void): () => void {
    this.unexpectedExitListeners.add(listener);
    return () => {
      this.unexpectedExitListeners.delete(listener);
    };
  }

  private baseUrl(settings: GeminiBridgeSettings): string {
    const host = this.guard.assertLoopbackHost(settings.host);
    return `http://${host}:${settings.port}`;
  }

  private async appendServiceLog(line: string): Promise<void> {
    const logDir = this.getLogDir();
    await fs.mkdir(logDir, { recursive: true });
    const safeLine = `${new Date().toISOString()} ${redactSecretText(line.trimEnd())}\n`;
    await fs.appendFile(this.getLogFilePath(), safeLine, 'utf8').catch(() => undefined);
  }

  private async ensureManagedFiles(settings: GeminiBridgeSettings): Promise<{ allowlistPath: string; keyFilePath: string }> {
    const configDir = path.join(this.dataDir, 'config');
    const runtimeDir = path.join(this.dataDir, 'runtime');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });

    let allowlistPath = settings.allowlistPath.trim();
    if (!allowlistPath) {
      allowlistPath = path.join(configDir, 'allowlist.toml');
      await fs.writeFile(allowlistPath, DEFAULT_MANAGED_ALLOWLIST_TOML, 'utf8');
    }

    const keyFilePath = settings.keyFilePath.trim() || path.join(runtimeDir, 'secret.key');
    return { allowlistPath, keyFilePath };
  }

  async startService(settings: GeminiBridgeSettings, initialWorkspace: string): Promise<{ started: boolean; detail: string }> {
    const host = this.guard.assertLoopbackHost(settings.host);
    if (settings.connectionMode === 'external_http') {
      try {
        const health = await this.getHealth(settings);
        this.serviceState = health.status === 'ok' ? 'running' : 'error';
        this.lastError = health.status === 'ok' ? null : 'External GemLatch reported unhealthy status';
        return { started: health.status === 'ok', detail: `Connected to external GemLatch v${health.version}` };
      } catch (error) {
        this.serviceState = 'error';
        this.lastError = redactSecretText(String(error));
        return { started: false, detail: this.lastError };
      }
    }

    if (this.child && !this.child.killed && this.child.exitCode === null) {
      try {
        const health = await this.getHealth(settings);
        if (health.status === 'ok') {
          this.serviceState = 'running';
          return { started: true, detail: `GemLatch v${health.version} already running` };
        }
      } catch {
        await this.stopService();
      }
    }

    const exe = settings.executablePath.trim();
    if (!exe) {
      this.serviceState = 'error';
      this.lastError = 'GemLatch executable path is not configured.';
      return { started: false, detail: this.lastError };
    }
    const exists = await fs.stat(exe).then((s) => s.isFile()).catch(() => false);
    if (!exists) {
      this.serviceState = 'error';
      this.lastError = `GemLatch executable not found: ${exe}`;
      return { started: false, detail: this.lastError };
    }

    const rootDir = initialWorkspace.trim() || path.join(this.dataDir, 'idle-workspace');
    await fs.mkdir(rootDir, { recursive: true });
    const { allowlistPath, keyFilePath } = await this.ensureManagedFiles(settings);

    this.serviceState = 'starting';
    this.lastError = null;
    this.intentionalStop = false;

    const args = [
      '--root', rootDir,
      '--host', host,
      '--port', String(settings.port),
      '--allowlist', allowlistPath,
      '--key-file', keyFilePath,
      '--enable-delegate'
    ];

    const proc = spawn(exe, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = proc;

    proc.stdout?.on('data', (chunk: Buffer) => {
      void this.appendServiceLog(`[stdout] ${chunk.toString('utf8')}`);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      void this.appendServiceLog(`[stderr] ${chunk.toString('utf8')}`);
    });
    proc.on('error', (error) => {
      this.lastError = redactSecretText(error.message);
      this.serviceState = 'error';
      void this.appendServiceLog(`[error] ${error.message}`);
    });
    proc.on('exit', (code, signal) => {
      const wasIntentional = this.intentionalStop;
      if (this.child === proc) this.child = null;
      if (wasIntentional) {
        this.serviceState = 'stopped';
        return;
      }
      this.serviceState = 'error';
      this.lastError = `GemLatch exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      void this.appendServiceLog(`[exit] ${this.lastError}`);
      logWarn(`gemini-bridge: ${this.lastError}`);
      for (const listener of this.unexpectedExitListeners) {
        try { listener({ code, signal }); } catch { /* isolate listener failure */ }
      }
    });

    for (let i = 0; i < 40; i++) {
      if (proc.exitCode !== null) break;
      try {
        const health = await this.getHealth(settings);
        if (health.status === 'ok') {
          this.serviceState = 'running';
          this.lastError = null;
          logInfo(`gemini-bridge: started GemLatch v${health.version} on ${host}:${settings.port}`);
          return { started: true, detail: `Started GemLatch v${health.version} on ${host}:${settings.port}` };
        }
      } catch {
        /* wait for startup */
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    const detail = this.lastError ?? `GemLatch did not become healthy on ${host}:${settings.port}`;
    this.lastError = detail;
    this.serviceState = 'error';
    await this.stopService();
    return { started: false, detail };
  }

  async stopService(): Promise<void> {
    const proc = this.child;
    if (!proc) {
      this.serviceState = 'stopped';
      return;
    }
    this.intentionalStop = true;
    this.child = null;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      proc.once('exit', finish);
      try {
        proc.kill();
      } catch {
        finish();
      }
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        finish();
      }, 3000);
      timer.unref?.();
    });
    this.serviceState = 'stopped';
  }

  async restartService(settings: GeminiBridgeSettings, initialWorkspace: string): Promise<{ started: boolean; detail: string }> {
    await this.stopService();
    return this.startService(settings, initialWorkspace);
  }

  async getHealth(settings: GeminiBridgeSettings): Promise<GemLatchHealthPayload> {
    return this.transport.getHealth(settings);
  }

  async switchWorkspace(settings: GeminiBridgeSettings, workspace: string): Promise<{ ok: boolean; error?: string }> {
    return this.transport.switchWorkspace(settings, workspace);
  }

  async cancelTask(
    settings: GeminiBridgeSettings,
    upstreamTaskId: string,
    abortInflight = true
  ): Promise<{ cancelled: boolean; abortedInflight: number; error?: string }> {
    return this.transport.cancelTask(settings, upstreamTaskId, abortInflight);
  }

  async abortInflight(settings: GeminiBridgeSettings): Promise<{ cancelled: number }> {
    return this.transport.abortInflight(settings);
  }

  async runDoctor(settings: GeminiBridgeSettings, skipCdp = false): Promise<GemLatchDoctorPayload | null> {
    return this.transport.runDoctor(settings, skipCdp);
  }

  async runDelegate(
    settings: GeminiBridgeSettings,
    input: GemLatchDelegateCommandInput,
    options?: { signal?: AbortSignal; onSpawned?: (pid: number | null) => void }
  ): Promise<GemLatchDelegateExecResult> {
    return this.transport.runDelegate(settings, input, options);
  }

  private createDefaultTransport(): GeminiClientTransport {
    return {
      getHealth: async (settings) => {
        const res = await fetch(`${this.baseUrl(settings)}/health`, {
          method: 'GET',
          signal: AbortSignal.timeout(3000)
        });
        if (!res.ok) {
          throw new Error(`GemLatch /health returned HTTP ${res.status}`);
        }
        return (await res.json()) as GemLatchHealthPayload;
      },

      switchWorkspace: async (settings, workspace) => {
        const res = await fetch(`${this.baseUrl(settings)}/local/workspace`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ root: workspace }),
          signal: AbortSignal.timeout(5000)
        });
        if (res.ok) return { ok: true };
        const body = await res.text().catch(() => '');
        return { ok: false, error: `HTTP ${res.status}: ${redactSecretText(body.slice(0, 300))}` };
      },

      cancelTask: async (settings, upstreamTaskId, abortInflight) => {
        try {
          const res = await fetch(
            `${this.baseUrl(settings)}/local/tasks/${encodeURIComponent(upstreamTaskId)}/cancel`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ abort_inflight: abortInflight }),
              signal: AbortSignal.timeout(5000)
            }
          );
          if (!res.ok) {
            const body = await res.text().catch(() => '');
            return { cancelled: false, abortedInflight: 0, error: `HTTP ${res.status}: ${body.slice(0, 200)}` };
          }
          const payload = (await res.json()) as { aborted_inflight?: number };
          return { cancelled: true, abortedInflight: payload.aborted_inflight ?? 0 };
        } catch (error) {
          return { cancelled: false, abortedInflight: 0, error: String(error) };
        }
      },

      abortInflight: async (settings) => {
        const res = await fetch(`${this.baseUrl(settings)}/abort`, {
          method: 'POST',
          signal: AbortSignal.timeout(4000)
        });
        if (!res.ok) return { cancelled: 0 };
        const payload = (await res.json()) as { cancelled?: number };
        return { cancelled: payload.cancelled ?? 0 };
      },

      runDoctor: async (settings, skipCdp = false) => {
        const exe = settings.executablePath.trim();
        if (!exe) return null;
        const args = [
          'doctor',
          '--port', String(settings.port),
          '--cdp-port', String(settings.cdpPort),
          '--format', 'json'
        ];
        if (skipCdp) args.push('--skip-cdp');

        return new Promise<GemLatchDoctorPayload | null>((resolve) => {
          const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
          let stdout = '';
          const timer = setTimeout(() => child.kill(), 10_000);
          timer.unref?.();
          child.stdout?.on('data', (d: Buffer) => {
            if (stdout.length < 64_000) stdout += d.toString('utf8');
          });
          child.on('error', () => {
            clearTimeout(timer);
            resolve(null);
          });
          child.on('close', () => {
            clearTimeout(timer);
            try {
              resolve(JSON.parse(stdout.trim()) as GemLatchDoctorPayload);
            } catch {
              resolve(null);
            }
          });
        });
      },

      runDelegate: async (settings, input, options) => {
        const exe = settings.executablePath.trim();
        if (!exe) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'GemLatch executable path is not configured.',
            signal: null,
            spawnError: 'GemLatch executable path is not configured.'
          };
        }

        const tmpDir = path.join(this.dataDir, 'tmp');
        await fs.mkdir(tmpDir, { recursive: true });
        const taskFile = path.join(tmpDir, `${input.localTaskId}.md`);
        await fs.writeFile(taskFile, input.prompt, 'utf8');

        const args = [
          'delegate',
          '--task-file', taskFile,
          '--port', String(settings.port),
          '--cdp-port', String(settings.cdpPort),
          '--workspace', input.workspace,
          '--template', input.template,
          '--timeout-sec', String(input.timeoutSeconds),
          '--new-chat',
          '--format', 'json'
        ];
        const mention = (input.mention ?? settings.mention).trim().replace(/^@+/, '');
        if (mention) args.push('--mention', mention);
        if (input.uiMode?.trim()) args.push('--ui-mode', input.uiMode.trim());
        if (input.webModel?.trim()) args.push('--web-model', input.webModel.trim());
        for (const c of input.constraints) args.push('--constraint', c);
        for (const ac of input.acceptanceCriteria) args.push('--acceptance-note', ac);
        for (const cmd of input.acceptanceCommands) args.push('--acceptance', cmd);
        for (const cf of input.contextFiles) args.push('--context-file', cf);
        if (input.crossReview) args.push('--cross-review');
        if (input.failOnReviewBlocker) args.push('--fail-on-review-blocker');
        if (input.reportPathOverride) args.push('--report-path', input.reportPathOverride);

        try {
          return await new Promise<GemLatchDelegateExecResult>((resolve) => {
            const child = spawn(exe, args, {
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true
            });
            options?.onSpawned?.(child.pid ?? null);
            let stdout = '';
            let stderr = '';
            let settled = false;

            const finish = (result: GemLatchDelegateExecResult): void => {
              if (settled) return;
              settled = true;
              clearTimeout(graceTimer);
              options?.signal?.removeEventListener('abort', onAbort);
              resolve(result);
            };

            const onAbort = (): void => {
              try { child.kill(); } catch { /* ignore */ }
            };
            if (options?.signal?.aborted) {
              onAbort();
            } else {
              options?.signal?.addEventListener('abort', onAbort, { once: true });
            }

            // Grace watchdog slightly beyond GemLatch's own --timeout-sec to prevent hung processes.
            const graceMs = Math.max(15_000, (input.timeoutSeconds + 30) * 1000);
            const graceTimer = setTimeout(() => {
              try { child.kill(); } catch { /* ignore */ }
            }, graceMs);
            graceTimer.unref?.();

            child.stdout?.on('data', (d: Buffer) => {
              if (stdout.length < 128_000) stdout += d.toString('utf8');
            });
            child.stderr?.on('data', (d: Buffer) => {
              if (stderr.length < 128_000) stderr += d.toString('utf8');
            });
            child.on('error', (error) => {
              finish({
                exitCode: null,
                stdout,
                stderr: redactSecretText(`${stderr}\n${error.message}`.trim()),
                signal: null,
                spawnError: error.message
              });
            });
            child.on('close', (code, signal) => {
              finish({
                exitCode: code,
                stdout: redactSecretText(stdout),
                stderr: redactSecretText(stderr),
                signal
              });
            });
          });
        } finally {
          await fs.rm(taskFile, { force: true }).catch(() => undefined);
        }
      }
    };
  }
}
