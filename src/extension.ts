import * as vscode from 'vscode';

import type { Tenant } from './models/types';
import { CalendarPanel } from './panels/calendarPanel';
import { DashboardPanel } from './panels/dashboardPanel';
import { DocumentationPanel } from './panels/documentationPanel';
import { LakehousePanel } from './panels/lakehousePanel';
import { AlertService } from './services/alertService';
import { AuthService } from './services/authService';
import { FabricApiService } from './services/fabricApi';
import type { NotificationEntry } from './services/notificationLog';
import { NotificationLog } from './services/notificationLog';
import { StorageService } from './services/storageService';
import { NotificationsView } from './views/notificationsView';

// Services (initialized in activate, used across commands)
let _storage: StorageService;
let _alertService: AlertService;
let _pollingTimer: ReturnType<typeof setTimeout> | undefined;

// ─── Extension activation ─────────────────────────────────────────────────────

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  console.log('[FabricPulse] Activating...');

  // ── Initialize services ───────────────────────────────────────────────────

  // Created before anything else so even a storage failure below is recorded.
  const notificationLog = new NotificationLog(context.globalState);
  const notificationsView = new NotificationsView(notificationLog);
  context.subscriptions.push(
    notificationLog,
    notificationsView,
    vscode.commands.registerCommand('fabricPulse.showNotifications', () =>
      vscode.commands.executeCommand(`${NotificationsView.VIEW_ID}.focus`),
    ),
    vscode.commands.registerCommand('fabricPulse.clearNotifications', () =>
      notificationLog.clear(),
    ),
    vscode.commands.registerCommand(
      'fabricPulse.copyNotification',
      async (entry?: NotificationEntry) => {
        if (!entry) return;
        await vscode.env.clipboard.writeText(NotificationsView.formatForClipboard(entry));
      },
    ),
  );

  const authService = new AuthService();
  _storage = new StorageService(context, notificationLog);
  _alertService = new AlertService(_storage, context, notificationLog);

  try {
    await _storage.initialize();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    notificationLog.add('error', 'Storage', msg);
    vscode.window.showErrorMessage(`FabricPulse: ${msg}`, 'OK');
    return; // Extension still loads but without persistent storage
  }

  const fabricApi = new FabricApiService(authService);

  // Schedule daily report for already-configured tenants
  const tenants = context.globalState.get<Tenant[]>('fabricPulse.tenants', []);
  if (tenants.length > 0) {
    _alertService.scheduleDailyReport(tenants[0].tenantId);
  }

  // ── Register commands ─────────────────────────────────────────────────────

  context.subscriptions.push(
    // fabricPulse.openDashboard ─────────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.openDashboard', () => {
      DashboardPanel.createOrShow(
        context.extensionUri,
        fabricApi,
        _storage,
        _alertService,
        context,
        notificationLog,
      );
      startPolling();
    }),

    // fabricPulse.openCalendar ──────────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.openCalendar', () => {
      CalendarPanel.createOrShow(
        context.extensionUri,
        fabricApi,
        _storage,
        context,
        notificationLog,
      );
    }),

    // fabricPulse.openLakehouses ────────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.openLakehouses', () => {
      LakehousePanel.createOrShow(
        context.extensionUri,
        fabricApi,
        _storage,
        context,
        notificationLog,
      );
    }),

    // fabricPulse.openDocumentation ─────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.openDocumentation', () => {
      DocumentationPanel.createOrShow(context.extensionUri);
    }),

    // fabricPulse.addTenant ────────────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.addTenant', async () => {
      const name = await vscode.window.showInputBox({
        title: 'FabricPulse — Add Tenant',
        prompt: 'Enter a display name for this tenant',
        placeHolder: 'e.g. Production, Client A, Dev...',
        validateInput: (v) => (v.trim().length > 0 ? null : 'Name cannot be empty'),
      });
      if (!name) return;

      const tenantId = await vscode.window.showInputBox({
        title: 'FabricPulse — Add Tenant',
        prompt: 'Enter the Azure Tenant ID (GUID)',
        placeHolder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        validateInput: (v) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
            ? null
            : 'Invalid Tenant ID — must be a UUID (e.g. 6ba7b810-9dad-11d1-80b4-00c04fd430c8)',
      });
      if (!tenantId) return;

      const existing = context.globalState.get<Tenant[]>('fabricPulse.tenants', []);

      // Avoid duplicates
      if (existing.some((t) => t.tenantId.toLowerCase() === tenantId.trim().toLowerCase())) {
        vscode.window.showWarningMessage(`Tenant "${name}" is already configured.`);
        return;
      }

      const newTenant: Tenant = {
        id: tenantId.trim(),
        name: name.trim(),
        tenantId: tenantId.trim(),
      };
      existing.push(newTenant);
      await context.globalState.update('fabricPulse.tenants', existing);

      // Start daily report for first tenant
      if (existing.length === 1) {
        _alertService.scheduleDailyReport(newTenant.tenantId);
      }

      vscode.window.showInformationMessage(`✅ Tenant "${name}" added to FabricPulse`);

      // Refresh panels if open
      if (DashboardPanel.currentPanel) {
        DashboardPanel.currentPanel.reloadTenants();
        await DashboardPanel.currentPanel.refresh();
      }
      if (LakehousePanel.currentPanel) {
        LakehousePanel.currentPanel.reloadTenants();
        await LakehousePanel.currentPanel.refresh();
      }
      if (CalendarPanel.currentPanel) {
        CalendarPanel.currentPanel.reloadTenants();
        await CalendarPanel.currentPanel.refresh();
      }
    }),

    // fabricPulse.removeTenant ─────────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.removeTenant', async () => {
      const configured = context.globalState.get<Tenant[]>('fabricPulse.tenants', []);
      if (configured.length === 0) {
        vscode.window.showInformationMessage('FabricPulse: No tenant to remove.');
        return;
      }

      const picked = await vscode.window.showQuickPick(
        configured.map((tenant) => ({ label: tenant.name, description: tenant.tenantId, tenant })),
        { title: 'FabricPulse — Remove Tenant', placeHolder: 'Select the tenant to remove' },
      );
      if (!picked) return;
      const { id, name, tenantId } = picked.tenant;

      // A bulk run would keep asking for tokens of the tenant just removed.
      if (LakehousePanel.currentPanel?.isMaintaining(id)) {
        vscode.window.showWarningMessage(
          `FabricPulse: bulk maintenance is running on tenant "${name}". Stop it or wait for it to finish, then remove the tenant.`,
        );
        return;
      }

      const answer = await vscode.window.showWarningMessage(
        `Remove tenant "${name}" from FabricPulse?`,
        {
          modal: true,
          detail: `Tenant ID: ${tenantId}\n\nIts run history and favorites are kept on this machine.`,
        },
        'Remove Tenant',
      );
      if (answer !== 'Remove Tenant') return;

      // Re-read: the list may have changed while the dialogs were open.
      const remaining = context.globalState
        .get<Tenant[]>('fabricPulse.tenants', [])
        .filter((t) => t.id !== id);
      await context.globalState.update('fabricPulse.tenants', remaining);
      authService.clearCredential(tenantId);

      // The daily report follows the first tenant of the list
      if (remaining.length > 0) {
        _alertService.scheduleDailyReport(remaining[0].tenantId);
      } else {
        _alertService.stopDailyReport();
      }

      vscode.window.showInformationMessage(`Tenant "${name}" removed from FabricPulse`);

      // A panel that was showing the removed tenant moves to another one
      if (DashboardPanel.currentPanel?.reloadTenants()) {
        await DashboardPanel.currentPanel.refresh();
      }
      if (LakehousePanel.currentPanel?.reloadTenants()) {
        await LakehousePanel.currentPanel.refresh();
      }
      if (CalendarPanel.currentPanel?.reloadTenants()) {
        await CalendarPanel.currentPanel.refresh();
      }
    }),

    // fabricPulse.exportHistory ────────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.exportHistory', async () => {
      vscode.window.showInformationMessage(
        'Use the Export CSV / Export JSON buttons inside the History panel.',
      );
    }),

    // fabricPulse.clearHistory ─────────────────────────────────────────────
    vscode.commands.registerCommand('fabricPulse.clearHistory', async () => {
      const answer = await vscode.window.showWarningMessage(
        'This will permanently delete all locally stored pipeline run history. This cannot be undone.',
        { modal: true },
        'Delete All History',
      );
      if (answer !== 'Delete All History') return;

      _storage.clearAllHistory();
      vscode.window.showInformationMessage('FabricPulse: Local history cleared.');

      if (DashboardPanel.currentPanel) {
        await DashboardPanel.currentPanel.refresh();
      }
      CalendarPanel.currentPanel?.redraw();
    }),

    // Internal: open history for a specific pipeline ────────────────────────
    vscode.commands.registerCommand('fabricPulse.openHistory', async (pipelineId: string) => {
      if (!pipelineId) return;
      // Try to reconstruct a Pipeline object from storage so we can open HistoryPanel
      const lastRun = _storage.getLastRun(pipelineId);
      if (lastRun) {
        const { HistoryPanel: HP } = await import('./panels/historyPanel');
        HP.createOrShow(
          context.extensionUri,
          {
            id: pipelineId,
            displayName: lastRun.pipelineName,
            workspaceId: lastRun.workspaceId,
            workspaceName: lastRun.workspaceName,
            tenantId: lastRun.tenantId,
            itemType: (lastRun.itemType as import('./models/types').ItemType) ?? 'pipeline',
          },
          _storage,
          notificationLog,
        );
      } else if (DashboardPanel.currentPanel) {
        // Fallback: refresh the dashboard if we can't find the pipeline in storage
        await DashboardPanel.currentPanel.refresh();
      }
    }),
  );

  // ── Cleanup on deactivation ────────────────────────────────────────────────

  context.subscriptions.push({
    dispose: () => {
      stopPolling();
      _alertService.dispose();
      authService.dispose();
      _storage.close();
    },
  });

  console.log('[FabricPulse] Activated.');
}

// ─── Polling loop ─────────────────────────────────────────────────────────────

function startPolling(): void {
  stopPolling();

  // Re-reads the config on every tick — changes in VS Code settings apply
  // immediately without a restart.
  const scheduleNext = (): void => {
    const current = DashboardPanel.currentPanel;
    if (!current) {
      stopPolling();
      return;
    }
    const intervalSecs = vscode.workspace
      .getConfiguration('fabricPulse')
      .get<number>('pollingInterval', 60);
    current.setNextRefreshAt(new Date(Date.now() + intervalSecs * 1000).toISOString());
    _pollingTimer = setTimeout(tick, intervalSecs * 1000);
  };

  // The next tick is scheduled *before* the refresh runs, so the cadence never
  // depends on whether — or how long — this one finishes. A refresh that throws
  // or hangs (an expired token waiting on an interactive sign-in used to hang
  // indefinitely) now costs at most a skipped cycle instead of stopping
  // auto-refresh until the panel is reopened; the panel debounces an
  // overlapping refresh on its own.
  const tick = async (): Promise<void> => {
    if (!DashboardPanel.currentPanel) {
      stopPolling();
      return;
    }
    scheduleNext();
    try {
      // due: every item in scope is re-read this cycle, whatever its age.
      await DashboardPanel.currentPanel.refresh(false, false, true);
      // Runs triggered from the panel, which this refresh may not have read.
      await DashboardPanel.currentPanel?.pollWatchedRuns();
    } catch (err: unknown) {
      console.warn('[FabricPulse] Polling refresh failed — the loop continues:', err);
    }
  };

  scheduleNext();
}

function stopPolling(): void {
  if (_pollingTimer !== undefined) {
    clearTimeout(_pollingTimer);
    _pollingTimer = undefined;
  }
}

// ─── Extension deactivation ───────────────────────────────────────────────────

export function deactivate(): void {
  stopPolling();
}
