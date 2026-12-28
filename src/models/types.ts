// ─── Domain models ───────────────────────────────────────────────────────────

export type ItemType = 'pipeline' | 'semanticModel' | 'notebook' | 'copyJob' | 'dbtJob';

export interface Tenant {
  id: string; // same as tenantId, used as key
  name: string; // user-defined display name
  tenantId: string; // Azure tenant GUID
}

export interface Workspace {
  id: string;
  displayName: string;
  tenantId: string;
  isFavorite?: boolean;
}

export interface Pipeline {
  id: string;
  displayName: string;
  workspaceId: string;
  workspaceName: string;
  tenantId: string;
  itemType?: ItemType; // 'pipeline' (default) | 'semanticModel' | 'notebook' | 'copyJob' | 'dbtJob'
}

export type RunStatus =
  'Succeeded' | 'Failed' | 'InProgress' | 'Cancelled' | 'Queued' | 'NotStarted';

export interface PipelineRun {
  id: string;
  pipelineId: string;
  runId: string;
  status: RunStatus;
  startTime?: string;
  endTime?: string;
  durationMs?: number;
  errorMessage?: string;
}

export interface PipelineWithStatus extends Pipeline {
  lastRun?: PipelineRun;
  successRate7d?: number;
  avgDurationMs?: number;
  maxDurationMs?: number;
  minDurationMs?: number;
  isFavorite: boolean;
  alertEnabled: boolean;
  durationThresholdMs?: number;
  cachedRunCount?: number;
  nextRunAt?: string; // ISO-8601 UTC of the next scheduled run (computed)
  scheduleSummary?: string; // human-readable schedule description (tooltip)
  scheduleEnabled?: boolean; // false when a schedule exists but is paused
}

// ─── Storage models ───────────────────────────────────────────────────────────

export interface StoredRun {
  id?: number;
  tenantId: string;
  workspaceId: string;
  pipelineId: string;
  pipelineName: string;
  workspaceName: string;
  runId: string;
  status: string;
  startTime?: string;
  endTime?: string;
  durationMs?: number;
  errorMessage?: string;
  createdAt?: string;
  itemType?: string; // 'pipeline' (default) | 'semanticModel' | 'notebook' | 'copyJob' | 'dbtJob'
}

export interface Annotation {
  id?: number;
  pipelineId: string;
  date: string; // ISO date string
  note: string;
  createdAt?: string;
}

export interface Favorite {
  id?: number;
  tenantId: string;
  workspaceId: string;
  pipelineId: string;
  alertEnabled: boolean;
  durationThresholdMs?: number;
  itemType?: string; // 'pipeline' (default) | 'semanticModel' | 'notebook' | 'copyJob' | 'dbtJob'
  /** Names captured when the item was starred. The favorites-only refresh path
   *  rebuilds its view from pipeline_runs, so a favorite with no run recorded
   *  yet is absent from it — without these it had no name to persist and wrote
   *  the GUID. Undefined for favorites starred before this was stored. */
  displayName?: string;
  workspaceName?: string;
}

// ─── Lakehouse models ────────────────────────────────────────────────────────

export interface Lakehouse {
  id: string;
  displayName: string;
  description?: string;
  workspaceId: string;
  workspaceName: string;
  tenantId: string;
  sqlEndpointId?: string;
  connectionString?: string;
  sqlEndpointStatus?: 'InProgress' | 'Success' | 'Failed';
  isSchemaEnabled: boolean;
  defaultSchema?: string;
  isFavorite: boolean;
  tableCount?: number; // cached after first expand
}

export interface LakehouseTable {
  name: string;
  type: 'Managed' | 'External';
  format: string;
  location: string;
  schema?: string; // set for schema-enabled lakehouses (discovered via OneLake)
  sizeBytes?: number; // on-disk footprint, computed on demand
  lastMaintenanceAt?: string;
  maintenanceStatus?: string;
}

// ─── Lineage models ──────────────────────────────────────────────────────────

/** Where a shortcut points. OneLake targets are other Fabric items and can be
 *  followed; everything else (ADLS, S3, GCS, Dataverse…) is a dead end. */
export type ShortcutTarget =
  | { kind: 'oneLake'; workspaceId: string; itemId: string; path: string }
  | { kind: 'external'; type: string; location: string };

export interface LakehouseShortcut {
  name: string;
  /** Parent folder of the shortcut inside its lakehouse ('Tables', 'Tables/dbo', 'Files/x'…). */
  path: string;
  target: ShortcutTarget;
}

/** What `Get Item` tells us about a shortcut target. */
export interface FabricItemInfo {
  id: string;
  workspaceId: string;
  type: string; // 'Lakehouse', 'MirroredDatabase', 'Warehouse'…
  displayName: string;
}

/** Where a mirrored database reads from, taken from its definition. */
export interface MirrorSource {
  type: string; // 'AzureSqlDatabase', 'Snowflake', 'CosmosDb'…
  database?: string;
}

export type LineageNodeKind =
  | 'lakehouse'
  | 'mirror'
  | 'item' // any other OneLake item (warehouse, KQL database…)
  | 'external' // ADLS / S3 / GCS… location behind a shortcut
  | 'source'; // system a mirrored database replicates from

export interface LineageNode {
  /** `${workspaceId}/${itemId}` for items; `ext:` / `src:` prefixed otherwise. */
  id: string;
  kind: LineageNodeKind;
  label: string;
  workspaceId?: string;
  workspaceName?: string;
  itemId?: string;
  itemType?: string;
  /** Shown under the label: location of an external target, type of a mirror source. */
  detail?: string;
  /** 'inaccessible': the target item exists in a shortcut but the signed-in user
   *  cannot read it (403/404), so its name and type are unknown. */
  status: 'ok' | 'inaccessible';
}

export interface LineageShortcutRef {
  /** Table (or folder) name inside the downstream lakehouse. */
  name: string;
  /** Parent folder inside the downstream lakehouse. */
  path: string;
  area: 'Tables' | 'Files' | 'Other';
  /** Path inside the upstream item, when it is a OneLake target. */
  targetPath?: string;
}

/** Edges go upstream → downstream, i.e. in the direction the data flows.
 *  Shortcuts between the same two nodes are folded into one edge: a lakehouse
 *  with 80 shortcut tables into one mirror is a single arrow, not 80. */
export interface LineageEdge {
  from: string;
  to: string;
  kind: 'shortcut' | 'mirror';
  shortcuts: LineageShortcutRef[];
}

export interface LineageGraph {
  nodes: LineageNode[];
  edges: LineageEdge[];
  /** Non-fatal problems met while building (lakehouse unreadable, source unknown…). */
  warnings: string[];
}

export interface LakehouseState {
  tenants: Tenant[];
  currentTenantId: string;
  workspaces: Workspace[];
  lakehouses: Lakehouse[];
  selectedWorkspaceId: string;
  expandedLakehouseId: string;
  tables: LakehouseTable[];
  isLoading: boolean;
  error?: string;
}

// Messages sent FROM lakehouse webview TO extension
export type LakehouseToExtMsg =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'selectTenant'; tenantId: string }
  | { type: 'selectWorkspace'; workspaceId: string }
  | { type: 'toggleFavorite'; lakehouseId: string; workspaceId: string }
  | { type: 'expandLakehouse'; lakehouseId: string; workspaceId: string }
  | { type: 'collapseLakehouse' }
  | { type: 'copyConnectionString'; connectionString: string }
  | {
      type: 'runMaintenance';
      lakehouseId: string;
      workspaceId: string;
      tableName: string;
      schemaName?: string;
      vOrder: boolean;
      vacuum: boolean;
      vacuumRetention?: string;
    }
  | {
      type: 'computeTableSize';
      lakehouseId: string;
      workspaceId: string;
      tableName: string;
      schemaName?: string;
    }
  | { type: 'openInFabric'; lakehouseId: string; workspaceId: string; tenantId: string }
  | { type: 'openOverview'; lakehouseId: string; workspaceId: string }
  | {
      type: 'computeOverviewBatch';
      lakehouseId: string;
      workspaceId: string;
      tables: Array<{ name: string; schema?: string }>;
    }
  | { type: 'cancelOverviewBatch' }
  | {
      type: 'runBulkMaintenance';
      lakehouseId: string;
      workspaceId: string;
      tables: Array<{ name: string; schema?: string }>;
      vOrder: boolean;
      vacuum: boolean;
      vacuumRetention?: string;
    }
  | { type: 'cancelBulkMaintenance'; lakehouseId: string }
  | { type: 'loadLineage'; lakehouseId: string; workspaceId: string }
  | { type: 'cancelLineage' };

/** Live state of a bulk maintenance run, pushed to the Overview. */
export interface BulkMaintenanceProgress {
  lakehouseId: string;
  desc: string; // e.g. 'Optimize + V-Order + Vacuum'
  total: number;
  queued: number; // not started yet
  running: number; // started, no final status yet
  completed: number; // Completed or Deduped
  failed: number; // Failed, Cancelled, or could not start
  unknown: number; // no final status within the follow window, or no job id
  concurrency: number;
  stopping: boolean; // stop requested: no new table starts, running jobs finish
  finished: boolean;
}

// Messages sent FROM extension TO lakehouse webview
export type ExtToLakehouseMsg =
  | { type: 'updateState'; state: LakehouseState }
  | { type: 'sizeComputed'; tableName: string; schemaName?: string }
  | {
      type: 'toast';
      message: string;
      level: 'info' | 'success' | 'error' | 'warning';
      log?: boolean;
    }
  | { type: 'overviewReady'; lakehouseId: string; allTables: LakehouseTable[] }
  | {
      type: 'overviewBatchProgress';
      tableKey: string;
      sizeBytes: number;
      done: number;
      total: number;
      cancelled?: boolean;
    }
  | { type: 'bulkMaintenanceProgress'; progress: BulkMaintenanceProgress }
  | { type: 'lineageProgress'; lakehouseId: string; scanned: number }
  | { type: 'lineageReady'; lakehouseId: string; graph: LineageGraph }
  /** One table's maintenance status changed (started, progressed, ended). */
  | {
      type: 'maintenanceStatus';
      lakehouseId: string;
      tableKey: string;
      status: string;
      at: string;
      failureReason?: string;
    };

// ─── Pattern detection ────────────────────────────────────────────────────────

export interface PatternWarning {
  type: 'weekday' | 'timerange';
  description: string;
  failureCount: number;
  totalFailures: number;
}

// ─── Panel state ──────────────────────────────────────────────────────────────

export interface DashboardState {
  tenants: Tenant[];
  currentTenantId: string;
  workspaces: Workspace[];
  pipelines: PipelineWithStatus[];
  selectedWorkspaceId: string;
  lastRefreshed: string;
  nextRefreshAt: string;
  isFromCache: boolean;
  isLoading: boolean;
  batchProgress?: { done: number; total: number };
  error?: string;
  /** Set while a sign-in is waiting on the user, or after one failed. Drives the
   *  re-auth banner; absent when authentication is healthy. */
  auth?: { phase: 'pending' | 'failed'; message?: string };
}

export interface HistoryData {
  pipeline: Pipeline;
  runs: StoredRun[];
  annotations: Annotation[];
  period: '7d' | '30d' | '90d' | 'all';
  successRate: number;
  totalRuns: number;
  patterns: PatternWarning[];
  lastCachedAt?: string;
}

// ─── Webview ↔ Extension messages ────────────────────────────────────────────

// Messages sent FROM webview TO extension
export type WebviewToExtMsg =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'selectTenant'; tenantId: string }
  | { type: 'selectWorkspace'; workspaceId: string }
  | { type: 'toggleFavorite'; pipelineId: string; workspaceId: string; itemType?: ItemType }
  | { type: 'toggleWorkspaceFavorite'; workspaceId: string }
  | { type: 'rerunPipeline'; pipelineId: string; workspaceId: string; itemType?: ItemType }
  | { type: 'refreshPipeline'; pipelineId: string; workspaceId: string; itemType?: ItemType }
  | { type: 'copyRunId'; runId: string }
  | {
      type: 'openInFabric';
      pipelineId: string;
      workspaceId: string;
      tenantId: string;
      itemType?: ItemType;
    }
  | {
      type: 'viewMonitor';
      pipelineId: string;
      workspaceId: string;
      runId?: string;
      itemType?: ItemType;
    }
  | {
      type: 'viewHistory';
      pipelineId: string;
      workspaceId: string;
      pipelineName: string;
      workspaceName: string;
      itemType?: ItemType;
    }
  | { type: 'addTenant' }
  | { type: 'exportHistory'; pipelineId: string }
  | { type: 'fetchPipelineHistory'; pipelineId: string; workspaceId: string; itemType?: ItemType }
  | { type: 'blacklistWorkspace'; workspaceId: string; workspaceName: string }
  | { type: 'setFavoritesOnly'; enabled: boolean }
  | { type: 'reauthenticate' };

// Messages sent FROM extension TO webview (dashboard)
export type ExtToDashMsg =
  | { type: 'updateState'; state: DashboardState }
  /** log: false keeps a pure UI confirmation (e.g. "copied") out of the notification history. */
  | {
      type: 'toast';
      message: string;
      level: 'info' | 'success' | 'error' | 'warning';
      log?: boolean;
    };

// ─── Calendar models ──────────────────────────────────────────────────────────

/** An item that appears in the calendar, with what the webview needs to filter
 *  it exactly like the dashboard does (name, favorite, type, last status). */
export interface CalendarItem {
  id: string;
  displayName: string;
  workspaceId: string;
  workspaceName: string;
  itemType: ItemType;
  isFavorite: boolean;
  lastStatus?: string; // status of the most recent known run; undefined = never run
  scheduleSummary?: string;
  scheduleEnabled?: boolean; // false when a schedule exists but is paused
}

/** One block on the calendar.
 *  - `run`: a recorded run, drawn from its start to its end.
 *  - `planned`: an upcoming scheduled run, drawn up to start + the item's average duration.
 *  - `band`: a cron firing too often to draw run by run (every 5 min…), folded into one
 *    strip per day from its first to its last run. A band of recorded runs carries a
 *    `status`; a band of upcoming runs doesn't. */
export interface CalendarEvent {
  itemId: string;
  kind: 'run' | 'planned' | 'band';
  start: string; // ISO-8601 UTC
  end: string; // ISO-8601 UTC; equals `start` when no duration is known
  /** Runs, and bands of recorded runs (the worst status of the day — a failure shows). */
  status?: string;
  runId?: string; // runs only
  /** Planned/band events: true when the end comes from the average of past runs. */
  estimated?: boolean;
  /** Band events: e.g. "every 5 min · 96 runs · 2 failed". */
  label?: string;
}

export interface CalendarState {
  tenants: Tenant[];
  currentTenantId: string;
  workspaces: Workspace[];
  selectedWorkspaceId: string;
  favoritesOnly: boolean;
  items: CalendarItem[];
  events: CalendarEvent[];
  rangeStart: string; // ISO-8601 UTC, inclusive
  rangeEnd: string; // ISO-8601 UTC, exclusive
  lastRefreshed: string;
  nextRefreshAt: string; // ISO-8601 UTC of the next background refresh
  isLoading: boolean;
  progress?: { done: number; total: number };
  auth?: { phase: 'pending' | 'failed'; message?: string };
}

// Messages sent FROM calendar webview TO extension
export type CalendarToExtMsg =
  | { type: 'ready'; rangeStart: string; rangeEnd: string }
  | { type: 'refresh' }
  | { type: 'setRange'; rangeStart: string; rangeEnd: string }
  | { type: 'selectTenant'; tenantId: string }
  | { type: 'selectWorkspace'; workspaceId: string }
  | { type: 'setFavoritesOnly'; enabled: boolean }
  | { type: 'loadHistory'; itemIds: string[] }
  | { type: 'addTenant' }
  | { type: 'reauthenticate' }
  | { type: 'openInFabric'; itemId: string }
  | { type: 'viewHistory'; itemId: string };

// Messages sent FROM extension TO calendar webview
export type ExtToCalendarMsg =
  | { type: 'updateState'; state: CalendarState }
  | {
      type: 'toast';
      message: string;
      level: 'info' | 'success' | 'error' | 'warning';
      log?: boolean;
    };

// Messages sent FROM extension TO history panel
export type ExtToHistoryMsg =
  | { type: 'historyData'; data: HistoryData }
  | {
      type: 'toast';
      message: string;
      level: 'info' | 'success' | 'error' | 'warning';
      log?: boolean;
    };

// Messages sent FROM history webview TO extension
export type HistoryToExtMsg =
  | { type: 'ready' }
  | { type: 'setPeriod'; period: '7d' | '30d' | '90d' | 'all' }
  | { type: 'addAnnotation'; date: string; note: string }
  | { type: 'exportCsv' }
  | { type: 'exportJson' }
  | { type: 'openRun'; runId: string };
