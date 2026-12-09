/**
 * Renderer controller for Settings -> Gemini Bridge (GemLatch).
 *
 * Uses only the fixed preload API (`window.api.gemini*`), stays cleanly decoupled
 * from the rest of `renderer/main.ts`, and never renders raw unescaped HTML.
 */

import type {
  GeminiBridgeSettings,
  GeminiBridgeStatus,
  GeminiTaskRecord
} from '../shared/gemini-bridge.js';

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function summarizeTests(task: GeminiTaskRecord): string {
  if (!task.test_results || task.test_results.length === 0) return '—';
  const passed = task.test_results.filter((t) => t.passed).length;
  return `${passed}/${task.test_results.length} passed`;
}

function unwrap<T>(reply: { ok: true; data: T } | { ok: false; error: string } | null | undefined): T | null {
  if (!reply) return null;
  if (!reply.ok) throw new Error(reply.error);
  return reply.data ?? null;
}

export function initGeminiBridgePanel(): void {
  const section = byId<HTMLElement>('geminiBridgeSection');
  if (!section || typeof window.api?.geminiGetConfig !== 'function') return;

  const enabledEl = byId<HTMLInputElement>('geminiBridgeEnabled');
  const exeEl = byId<HTMLInputElement>('geminiBridgeExecutablePath');
  const browseBtn = byId<HTMLButtonElement>('geminiBridgeBrowseExe');
  const connModeEl = byId<HTMLSelectElement>('geminiBridgeConnectionMode');
  const hostEl = byId<HTMLSelectElement>('geminiBridgeHost');
  const portEl = byId<HTMLInputElement>('geminiBridgePort');
  const cdpPortEl = byId<HTMLInputElement>('geminiBridgeCdpPort');
  const mentionEl = byId<HTMLInputElement>('geminiBridgeMention');
  const workspaceEl = byId<HTMLInputElement>('geminiBridgeDefaultWorkspace');
  const timeoutEl = byId<HTMLInputElement>('geminiBridgeTimeoutSeconds');
  const readOnlyEl = byId<HTMLInputElement>('geminiBridgeDefaultReadOnly');
  const autoReviewEl = byId<HTMLInputElement>('geminiBridgeAutoReview');
  const autoVerifyEl = byId<HTMLInputElement>('geminiBridgeAutoVerify');
  const useWorktreeEl = byId<HTMLInputElement>('geminiBridgeUseWorktree');
  const maxConcEl = byId<HTMLInputElement>('geminiBridgeMaxConcurrent');

  const saveBtn = byId<HTMLButtonElement>('geminiBridgeSave');
  const startBtn = byId<HTMLButtonElement>('geminiBridgeStart');
  const stopBtn = byId<HTMLButtonElement>('geminiBridgeStop');
  const restartBtn = byId<HTMLButtonElement>('geminiBridgeRestart');
  const testBtn = byId<HTMLButtonElement>('geminiBridgeTest');
  const openLogsBtn = byId<HTMLButtonElement>('geminiBridgeOpenLogs');
  const openReportsBtn = byId<HTMLButtonElement>('geminiBridgeOpenReports');

  const serviceStatusEl = byId<HTMLElement>('geminiBridgeServiceStatus');
  const geminiConnEl = byId<HTMLElement>('geminiBridgeConnectionStatus');
  const activeTaskEl = byId<HTMLElement>('geminiBridgeActiveTask');
  const feedbackEl = byId<HTMLElement>('geminiBridgeFeedback');
  const tasksListEl = byId<HTMLElement>('geminiBridgeTasksList');
  const logPreviewEl = byId<HTMLElement>('geminiBridgeLogPreview');

  let busy = false;

  const setFeedback = (text: string, isError = false): void => {
    if (!feedbackEl) return;
    feedbackEl.textContent = text;
    feedbackEl.hidden = !text;
    feedbackEl.classList.toggle('is-warn', isError);
  };

  const applyConfigToForm = (cfg: GeminiBridgeSettings): void => {
    if (enabledEl) enabledEl.checked = cfg.enabled === true;
    if (exeEl) exeEl.value = cfg.executablePath ?? '';
    if (connModeEl) connModeEl.value = cfg.connectionMode ?? 'managed_process';
    if (hostEl) hostEl.value = cfg.host === 'localhost' ? 'localhost' : '127.0.0.1';
    if (portEl) portEl.value = String(cfg.port ?? 3006);
    if (cdpPortEl) cdpPortEl.value = String(cfg.cdpPort ?? 9222);
    if (mentionEl) mentionEl.value = cfg.mention ?? 'gemlatch';
    if (workspaceEl) workspaceEl.value = cfg.defaultWorkspace ?? '';
    if (timeoutEl) timeoutEl.value = String(cfg.defaultTimeoutSeconds ?? 600);
    if (readOnlyEl) readOnlyEl.checked = cfg.defaultReadOnly !== false;
    if (autoReviewEl) autoReviewEl.checked = cfg.autoReview === true;
    if (autoVerifyEl) autoVerifyEl.checked = cfg.autoVerify !== false;
    if (useWorktreeEl) useWorktreeEl.checked = cfg.useWorktreeForWrite !== false;
    if (maxConcEl) maxConcEl.value = '1';
  };

  const readFormPatch = (): Partial<GeminiBridgeSettings> => ({
    enabled: enabledEl?.checked === true,
    executablePath: exeEl?.value.trim() ?? '',
    connectionMode: (connModeEl?.value === 'external_http' ? 'external_http' : 'managed_process'),
    host: hostEl?.value === 'localhost' ? 'localhost' : '127.0.0.1',
    port: Math.max(1024, Math.min(65535, Number(portEl?.value) || 3006)),
    cdpPort: Math.max(1024, Math.min(65535, Number(cdpPortEl?.value) || 9222)),
    mention: mentionEl?.value.trim() || 'gemlatch',
    defaultWorkspace: workspaceEl?.value.trim() ?? '',
    defaultTimeoutSeconds: Math.max(30, Math.min(3600, Number(timeoutEl?.value) || 600)),
    defaultReadOnly: readOnlyEl?.checked !== false,
    autoReview: autoReviewEl?.checked === true,
    autoVerify: autoVerifyEl?.checked !== false,
    useWorktreeForWrite: useWorktreeEl?.checked !== false,
    maxConcurrentTasks: 1
  });

  const renderStatus = (status: GeminiBridgeStatus): void => {
    if (serviceStatusEl) {
      const version = status.gemlatch_version ? ` v${status.gemlatch_version}` : '';
      serviceStatusEl.textContent = status.service_reachable
        ? `Running${version} (${status.endpoint})`
        : `${status.service_state} (${status.endpoint})`;
    }
    if (geminiConnEl) {
      const label = status.gemini_connected === true
        ? 'Connected'
        : status.gemini_connected === false
          ? 'Not connected'
          : 'Unknown';
      geminiConnEl.textContent = `${label} — ${status.gemini_connection_detail}`;
    }
    if (activeTaskEl) {
      activeTaskEl.textContent = status.active_task_id
        ? `${status.active_task_id} (${status.active_task_status ?? 'running'}, queued: ${status.queued_count})`
        : `Idle (queued: ${status.queued_count}, max concurrency: ${status.max_concurrency})`;
    }
  };

  const renderTasks = (tasks: GeminiTaskRecord[]): void => {
    if (!tasksListEl) return;
    tasksListEl.textContent = '';
    if (tasks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'gemini-bridge-empty';
      empty.textContent = 'No Gemini Bridge tasks recorded yet.';
      tasksListEl.appendChild(empty);
      return;
    }

    for (const task of tasks.slice(0, 20)) {
      const row = document.createElement('div');
      row.className = 'gemini-bridge-task-row';

      const head = document.createElement('div');
      head.className = 'gemini-bridge-task-head';

      const title = document.createElement('strong');
      title.textContent = `${task.task_id} · ${task.status} (${task.mode})`;
      head.appendChild(title);

      const meta = document.createElement('span');
      meta.className = 'gemini-bridge-task-meta';
      meta.textContent = `${formatDuration(task.duration_ms)} · Tests: ${summarizeTests(task)}`;
      head.appendChild(meta);
      row.appendChild(head);

      const preview = document.createElement('div');
      preview.className = 'gemini-bridge-task-preview';
      preview.textContent = task.summary || task.error || task.task_preview;
      row.appendChild(preview);

      const actions = document.createElement('div');
      actions.className = 'gemini-bridge-task-actions';

      if (task.report_path) {
        const viewBtn = document.createElement('button');
        viewBtn.type = 'button';
        viewBtn.className = 'btn btn-sm';
        viewBtn.textContent = 'View report';
        viewBtn.addEventListener('click', () => {
          void window.api.geminiOpenReports({ taskId: task.task_id });
        });
        actions.appendChild(viewBtn);
      }

      if (task.status === 'queued' || task.status === 'running' || task.status === 'verifying') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-sm';
        cancelBtn.textContent = 'Cancel task';
        cancelBtn.addEventListener('click', async () => {
          await window.api.geminiCancelTask(task.task_id);
          await refreshAll();
        });
        actions.appendChild(cancelBtn);
      }

      row.appendChild(actions);
      tasksListEl.appendChild(row);
    }
  };

  const refreshAll = async (runDoctor = false): Promise<void> => {
    try {
      const [statusReply, tasksReply, logReply] = await Promise.all([
        window.api.geminiStatus({ runDoctor }),
        window.api.geminiTasks({ limit: 20 }),
        window.api.geminiReadLogTail()
      ]);
      const status = unwrap(statusReply);
      const tasks = unwrap(tasksReply);
      const logTail = unwrap(logReply);
      if (status) renderStatus(status);
      if (Array.isArray(tasks)) renderTasks(tasks);
      if (logPreviewEl && logTail && Array.isArray(logTail.lines)) {
        logPreviewEl.textContent = logTail.lines.length > 0
          ? logTail.lines.slice(-25).join('\n')
          : 'No GemLatch service log lines yet.';
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error), true);
    }
  };

  const withBusy = async (label: string, work: () => Promise<void>): Promise<void> => {
    if (busy) return;
    busy = true;
    setFeedback(label, false);
    try {
      await work();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error), true);
    } finally {
      busy = false;
    }
  };

  browseBtn?.addEventListener('click', () => {
    void withBusy('Selecting executable…', async () => {
      const picked = unwrap(await window.api.geminiPickExecutable());
      if (picked && !picked.canceled && picked.path && exeEl) {
        exeEl.value = picked.path;
        setFeedback('Selected executable path. Click Save to persist.');
      } else {
        setFeedback('');
      }
    });
  });

  saveBtn?.addEventListener('click', () => {
    void withBusy('Saving Gemini Bridge settings…', async () => {
      const res = unwrap(await window.api.geminiSaveConfig(readFormPatch()));
      if (!res) return;
      applyConfigToForm(res.config);
      renderStatus(res.status);
      setFeedback('Gemini Bridge settings saved.');
    });
  });

  startBtn?.addEventListener('click', () => {
    void withBusy('Starting GemLatch service…', async () => {
      const res = unwrap(await window.api.geminiServiceStart());
      if (!res) return;
      renderStatus(res.status);
      setFeedback(res.detail, !res.started);
      await refreshAll(false);
    });
  });

  stopBtn?.addEventListener('click', () => {
    void withBusy('Stopping GemLatch service…', async () => {
      const res = unwrap(await window.api.geminiServiceStop());
      if (!res) return;
      renderStatus(res.status);
      setFeedback('GemLatch service stopped.');
      await refreshAll(false);
    });
  });

  restartBtn?.addEventListener('click', () => {
    void withBusy('Restarting GemLatch service…', async () => {
      const res = unwrap(await window.api.geminiServiceRestart());
      if (!res) return;
      renderStatus(res.status);
      setFeedback(res.detail, !res.started);
      await refreshAll(false);
    });
  });

  testBtn?.addEventListener('click', () => {
    void withBusy('Probing GemLatch gateway and Gemini Web readiness…', async () => {
      const status = unwrap(await window.api.geminiTestConnection());
      if (!status) return;
      renderStatus(status);
      const summary = status.doctor_checks.length > 0
        ? status.doctor_checks.map((c) => `[${c.status.toUpperCase()}] ${c.name}: ${c.detail}`).join(' | ')
        : status.gemini_connection_detail;
      setFeedback(summary, !status.service_reachable || status.gemini_connected === false);
    });
  });

  openLogsBtn?.addEventListener('click', () => {
    void window.api.geminiOpenLogs();
  });

  openReportsBtn?.addEventListener('click', () => {
    void window.api.geminiOpenReports();
  });

  window.api.onGeminiChanged(() => {
    void refreshAll(false);
  });

  void window.api.geminiGetConfig().then((reply) => {
    if (!reply || !reply.ok || !reply.data) return;
    applyConfigToForm(reply.data);
    return refreshAll(false);
  }).catch(() => undefined);
}
