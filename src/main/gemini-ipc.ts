/**
 * Main-process IPC handlers for Gemini Bridge settings, service lifecycle,
 * task history inspection, cancellation, and safe log/report opening.
 */

import { dialog, ipcMain, shell, type BrowserWindow } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_GEMINI_BRIDGE,
  GEMINI_BRIDGE_CONNECTION_MODES,
  MAX_GEMINI_BRIDGE_TIMEOUT_SECONDS,
  MIN_GEMINI_BRIDGE_TIMEOUT_SECONDS,
  clampGeminiConcurrency,
  normalizeGeminiBridgeHost
} from '../shared/gemini-bridge.js';
import { getConfig, updateConfig } from './config.js';
import { getGeminiBridgeManager } from './gemini/index.js';
import { redactGeminiText } from './gemini/result-parser.js';
import { isContained } from './sandbox.js';
import { logInfo } from './logger.js';

const geminiConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  executablePath: z.string().max(4096).optional(),
  connectionMode: z.enum(GEMINI_BRIDGE_CONNECTION_MODES).optional(),
  host: z.string().max(64).optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  cdpPort: z.number().int().min(1024).max(65535).optional(),
  mention: z.string().max(128).optional(),
  defaultWorkspace: z.string().max(4096).optional(),
  defaultTimeoutSeconds: z.number().int().min(MIN_GEMINI_BRIDGE_TIMEOUT_SECONDS).max(MAX_GEMINI_BRIDGE_TIMEOUT_SECONDS).optional(),
  defaultReadOnly: z.boolean().optional(),
  autoReview: z.boolean().optional(),
  autoVerify: z.boolean().optional(),
  maxConcurrentTasks: z.number().int().min(1).max(8).optional(),
  allowlistPath: z.string().max(4096).optional(),
  keyFilePath: z.string().max(4096).optional(),
  uiMode: z.string().max(64).optional(),
  webModel: z.string().max(160).optional(),
  useWorktreeForWrite: z.boolean().optional()
}).strict();

const taskIdSchema = z.object({
  taskId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/)
});

const statusQuerySchema = z.object({
  runDoctor: z.boolean().optional()
}).optional();

const tasksQuerySchema = z.object({
  limit: z.number().int().min(1).max(200).optional()
}).optional();

const openReportSchema = z.object({
  taskId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).optional()
}).optional();

export function registerGeminiBridgeIpc(getWindow: () => BrowserWindow | null): void {
  const manager = getGeminiBridgeManager();
  manager.onStateChange(() => {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('gemini:changed');
    }
  });

  const handleReply = <T>(channel: string, fn: (arg: unknown) => Promise<T>): void => {
    ipcMain.handle(channel, async (_event, arg: unknown) => {
      try {
        return { ok: true as const, data: await fn(arg) };
      } catch (error) {
        return {
          ok: false as const,
          error: redactGeminiText(error instanceof Error ? error.message : String(error))
        };
      }
    });
  };

  handleReply('gemini:getConfig', async () => {
    return { ...DEFAULT_GEMINI_BRIDGE, ...(getConfig().geminiBridge ?? {}) };
  });

  handleReply('gemini:saveConfig', async (rawPatch) => {
    const patch = geminiConfigPatchSchema.parse(rawPatch ?? {});
    let stopped = false;
    const nextConfig = await updateConfig((latest) => {
      const current = { ...DEFAULT_GEMINI_BRIDGE, ...(latest.geminiBridge ?? {}) };
      const merged = {
        ...current,
        ...patch,
        host: normalizeGeminiBridgeHost(patch.host ?? current.host),
        mention: (patch.mention ?? current.mention).trim().replace(/^@+/, '') || DEFAULT_GEMINI_BRIDGE.mention,
        maxConcurrentTasks: clampGeminiConcurrency(patch.maxConcurrentTasks ?? current.maxConcurrentTasks)
      };
      return { ...latest, geminiBridge: merged };
    });

    if (nextConfig.geminiBridge?.enabled === false) {
      await manager.client.stopService();
      stopped = true;
    }
    logInfo(`gemini-bridge: settings saved (enabled=${nextConfig.geminiBridge?.enabled === true}, stopped=${stopped})`);
    return {
      config: nextConfig.geminiBridge ?? DEFAULT_GEMINI_BRIDGE,
      status: await manager.getStatus({ runDoctor: false })
    };
  });

  handleReply('gemini:status', async (rawOpts) => {
    const opts = statusQuerySchema.parse(rawOpts);
    return manager.getStatus({ runDoctor: opts?.runDoctor === true });
  });

  handleReply('gemini:tasks', async (rawOpts) => {
    await manager.init();
    const opts = tasksQuerySchema.parse(rawOpts);
    return manager.listTasks(opts?.limit ?? 50);
  });

  handleReply('gemini:serviceStart', async () => {
    const settings = { ...DEFAULT_GEMINI_BRIDGE, ...(getConfig().geminiBridge ?? {}) };
    const workspace = settings.defaultWorkspace || getConfig().roots.find((r) => !r.remote)?.path || '';
    const result = await manager.client.startService(settings, workspace);
    return { ...result, status: await manager.getStatus({ runDoctor: false }) };
  });

  handleReply('gemini:serviceStop', async () => {
    await manager.client.stopService();
    return { stopped: true, status: await manager.getStatus({ runDoctor: false }) };
  });

  handleReply('gemini:serviceRestart', async () => {
    const settings = { ...DEFAULT_GEMINI_BRIDGE, ...(getConfig().geminiBridge ?? {}) };
    const workspace = settings.defaultWorkspace || getConfig().roots.find((r) => !r.remote)?.path || '';
    const result = await manager.client.restartService(settings, workspace);
    return { ...result, status: await manager.getStatus({ runDoctor: false }) };
  });

  handleReply('gemini:testConnection', async () => {
    return manager.getStatus({ runDoctor: true });
  });

  handleReply('gemini:cancelTask', async (rawArgs) => {
    const { taskId } = taskIdSchema.parse(rawArgs);
    return manager.cancelTask(taskId);
  });

  handleReply('gemini:openLogs', async () => {
    const logDir = manager.client.getLogDir();
    await fs.mkdir(logDir, { recursive: true });
    const err = await shell.openPath(logDir);
    return { ok: err === '', error: err || null, path: logDir };
  });

  handleReply('gemini:openReports', async (rawArgs) => {
    const opts = openReportSchema.parse(rawArgs);
    const reportsDir = manager.getReportsDir();
    await fs.mkdir(reportsDir, { recursive: true });
    let target = reportsDir;
    if (opts?.taskId) {
      const candidateMd = path.resolve(reportsDir, opts.taskId, 'report.md');
      const candidateJson = path.resolve(reportsDir, opts.taskId, 'report.json');
      if (isContained(reportsDir, candidateMd)) {
        const mdExists = await fs.stat(candidateMd).then((s) => s.isFile()).catch(() => false);
        const jsonExists = await fs.stat(candidateJson).then((s) => s.isFile()).catch(() => false);
        if (mdExists) target = candidateMd;
        else if (jsonExists) target = candidateJson;
      }
    }
    const err = await shell.openPath(target);
    return { ok: err === '', error: err || null, path: target };
  });

  handleReply('gemini:pickExecutable', async () => {
    const win = getWindow();
    const result = await dialog.showOpenDialog(win ?? undefined as never, {
      title: 'Select GemLatch Executable',
      properties: ['openFile'],
      filters: process.platform === 'win32'
        ? [{ name: 'Executable', extensions: ['exe'] }, { name: 'All Files', extensions: ['*'] }]
        : [{ name: 'All Files', extensions: ['*'] }]
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true, path: null };
    return { canceled: false, path: result.filePaths[0] };
  });

  handleReply('gemini:readLogTail', async () => {
    const file = manager.client.getLogFilePath();
    try {
      const raw = await fs.readFile(file, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean).slice(-120);
      return { lines: lines.map((line) => redactGeminiText(line)), path: file };
    } catch {
      return { lines: [], path: file };
    }
  });
}
