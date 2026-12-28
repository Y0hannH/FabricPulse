import fetch from 'node-fetch';

import type {
  FabricItemInfo,
  Lakehouse,
  LakehouseShortcut,
  LakehouseTable,
  MirrorSource,
  Pipeline,
  PipelineRun,
  RunStatus,
  Workspace,
} from '../models/types';
import type { AuthService } from './authService';
import { FABRIC_SCOPE, ONELAKE_SCOPE, POWERBI_SCOPE } from './authService';
import type { ScheduleDef, ScheduleInfo } from './scheduleService';
import { combineSchedules } from './scheduleService';

const BASE_URL = 'https://api.fabric.microsoft.com/v1';
const POWERBI_BASE_URL = 'https://api.powerbi.com/v1.0/myorg';
const ONELAKE_BASE = 'https://onelake.dfs.fabric.microsoft.com';
const MAX_RETRIES = 3;
const FETCH_TIMEOUT_MS = 30_000; // 30 s per request — prevents indefinite hangs
const MAX_RETRY_WAIT_MS = 60_000; // never wait more than 60 s regardless of Retry-After header

/** Ensure a UTC datetime string from the Fabric API has a trailing 'Z'.
 *  The API returns fields named *Utc but omits the timezone designator,
 *  causing JavaScript to parse them as local time instead of UTC. */
function asUtcIso(s: string): string {
  return s.endsWith('Z') ? s : s + 'Z';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wraps a fetch call with automatic retry on 429 (rate limit).
 *  Reads the Retry-After header (seconds) and waits before retrying.
 *  Falls back to exponential backoff if the header is absent. */
async function fetchWithRetry(
  fn: () => Promise<import('node-fetch').Response>,
  label: string,
): Promise<import('node-fetch').Response> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const response = await fn();

    if (response.status !== 429) {
      return response;
    }

    if (attempt === MAX_RETRIES) {
      // Return the 429 response so callers can surface the error normally
      return response;
    }

    const retryAfterHeader = response.headers.get('Retry-After');
    const retrySecs = retryAfterHeader ? parseInt(retryAfterHeader, 10) : NaN;
    const waitMs = isNaN(retrySecs)
      ? Math.min(1000 * 2 ** attempt, 30_000) // exponential backoff, capped at 30 s
      : Math.min(retrySecs * 1000, MAX_RETRY_WAIT_MS);

    console.warn(
      `[FabricPulse] 429 rate limit on ${label} — retrying in ${waitMs}ms (attempt ${attempt + 1}/${MAX_RETRIES})`,
    );
    await sleep(waitMs);
  }

  // Should never reach here but TypeScript requires a return
  throw new Error(`[FabricPulse] fetchWithRetry: exhausted all retries on ${label}`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Throws if any of the given ID strings is not a valid UUID.
 *  Prevents path-injection when IDs are interpolated into API URLs. */
function assertUuids(...ids: string[]): void {
  for (const id of ids) {
    if (!UUID_RE.test(id)) {
      throw new Error(`Invalid UUID: ${id}`);
    }
  }
}

/** Validates that a pagination URL returned by the API points to the expected origin.
 *  Prevents SSRF / token exfiltration if an API response is tampered with. */
function isSafeNextUrl(nextUrl: string, expectedBase: string): boolean {
  try {
    const next = new URL(nextUrl);
    const base = new URL(expectedBase);
    return next.origin === base.origin;
  } catch {
    return false;
  }
}

/** Reads a shortcut's `target` object. Fabric names the sub-object after the
 *  target type (oneLake, adlsGen2, amazonS3…) and each carries a different set of
 *  fields, so anything that isn't OneLake is reduced to a type and a location. */
function parseShortcutTarget(
  target: ({ type?: string } & Record<string, unknown>) | undefined,
): LakehouseShortcut['target'] | undefined {
  if (!target?.type) return undefined;

  const oneLake = target.oneLake as
    { workspaceId?: string; itemId?: string; path?: string } | undefined;
  if (target.type === 'OneLake') {
    if (!oneLake?.workspaceId || !oneLake.itemId) return undefined;
    return {
      kind: 'oneLake',
      workspaceId: oneLake.workspaceId,
      itemId: oneLake.itemId,
      path: oneLake.path ?? '',
    };
  }

  const detail = Object.entries(target).find(
    ([key, value]) => key !== 'type' && value && typeof value === 'object',
  )?.[1] as
    | { location?: string; bucket?: string; subpath?: string; environmentDomain?: string }
    | undefined;
  // `subpath` comes with or without a leading slash, and S3-compatible stores name
  // the bucket apart from the endpoint.
  const location = [detail?.location ?? detail?.environmentDomain, detail?.bucket, detail?.subpath]
    .filter(Boolean)
    .map((part) => part!.replace(/^\/+|\/+$/g, ''))
    .join('/');
  return { kind: 'external', type: target.type, location };
}

// ─── Response interfaces ─────────────────────────────────────────────────────

interface FabricListResponse<T> {
  value: T[];
  continuationToken?: string;
  continuationUri?: string;
}

interface FabricWorkspace {
  id: string;
  displayName: string;
  type: string;
}

interface FabricPipeline {
  id: string;
  displayName: string;
  type: string;
}

interface FabricRun {
  id: string;
  itemId?: string;
  jobType?: string;
  invokeType?: string;
  status: string;
  // The jobs/instances API returns UTC-suffixed field names
  startTimeUtc?: string;
  endTimeUtc?: string;
  failureReason?: { message?: string; errorCode?: string };
}

/** Power BI REST API refresh history item (different shape from Fabric jobs/instances). */
interface PbiRefreshItem {
  requestId?: string; // GUID — used as runId
  id: number | string; // internal numeric ID
  refreshType?: string; // 'Scheduled' | 'Manual' | 'ViaEnhancedApi' | …
  startTime?: string; // ISO 8601 (already has Z)
  endTime?: string; // ISO 8601 (already has Z)
  status: string; // 'Completed' | 'Failed' | 'Unknown' | 'Disabled'
  serviceExceptionJson?: string | null; // JSON-encoded error details
}

interface PbiListResponse<T> {
  value: T[];
  '@odata.context'?: string;
  '@odata.nextLink'?: string; // OData pagination
}

// ─────────────────────────────────────────────────────────────────────────────

export class FabricApiService {
  constructor(public readonly auth: AuthService) {}

  // ─── Authenticated fetch ──────────────────────────────────────────────────

  /** Every authenticated call goes through here so 401s are handled uniformly.
   *
   *  A 401 is retried once against a freshly minted token: the old one had
   *  simply expired, and dropping just that token lets MSAL renew silently from
   *  its refresh token. Only when the replay *also* returns 401 is the
   *  credential itself considered dead and discarded — which is what forces the
   *  full interactive sign-in. Doing that on the first 401 (as before) threw
   *  away a perfectly good refresh token and popped a browser window for what
   *  was just an expired access token. */
  private async authedFetch(
    tenantId: string,
    scope: string,
    url: string,
    label: string,
    options?: { method?: string; body?: string; json?: boolean },
  ): Promise<import('node-fetch').Response> {
    const send = async (token: string) =>
      fetchWithRetry(
        () =>
          fetch(url, {
            method: options?.method ?? 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              ...(options?.json ? { 'Content-Type': 'application/json' } : {}),
            },
            body: options?.body,
            timeout: FETCH_TIMEOUT_MS,
          }),
        label,
      );

    const response = await send(await this.auth.getToken(tenantId, scope));
    if (response.status !== 401) return response;

    console.warn(`[FabricPulse] 401 on ${label} — renewing the access token and replaying once`);
    this.auth.clearAccessToken(tenantId, scope);
    const retried = await send(await this.auth.getToken(tenantId, scope));

    if (retried.status === 401) {
      console.warn(
        `[FabricPulse] 401 on ${label} after renewal — credential is no longer valid, re-authentication required`,
      );
      this.auth.clearCredential(tenantId);
    }
    return retried;
  }

  // ─── Internal helpers — Fabric API ────────────────────────────────────────

  private async request<T>(
    tenantId: string,
    path: string,
    options?: { method?: string; body?: string },
  ): Promise<T> {
    const url = `${BASE_URL}${path}`;

    const response = await this.authedFetch(tenantId, FABRIC_SCOPE, url, path.split('?')[0], {
      method: options?.method,
      body: options?.body,
      json: true,
    });

    if (!response.ok) {
      let detail = '';
      try {
        const err = (await response.json()) as { message?: string; errorCode?: string };
        detail = err.message ?? err.errorCode ?? '';
      } catch {
        /* ignore */
      }
      throw new Error(
        `Fabric API error ${response.status} on ${path.split('?')[0]}${detail ? `: ${detail}` : ''}`,
      );
    }

    return response.json() as Promise<T>;
  }

  /** Follows continuationUri to fetch all pages.
   *  Capped at MAX_PAGES to prevent unbounded memory usage from a runaway API. */
  private async listAll<T>(tenantId: string, path: string): Promise<T[]> {
    const MAX_PAGES = 50;
    const MAX_ITEMS = 5_000;

    const results: T[] = [];
    let url: string | undefined = `${BASE_URL}${path}`;
    let pages = 0;

    while (url) {
      if (pages >= MAX_PAGES) {
        console.warn(
          `[FabricPulse] listAll: hit ${MAX_PAGES}-page limit on ${path}, truncating results`,
        );
        break;
      }
      if (results.length >= MAX_ITEMS) {
        console.warn(
          `[FabricPulse] listAll: hit ${MAX_ITEMS}-item limit on ${path}, truncating results`,
        );
        break;
      }

      // Token is re-read on each page (from cache) so a long pagination
      // sequence can't outlive it
      const response = await this.authedFetch(tenantId, FABRIC_SCOPE, url, path.split('?')[0]);

      if (!response.ok) {
        throw new Error(`Fabric API error ${response.status} on ${path.split('?')[0]}`);
      }

      const data = (await response.json()) as FabricListResponse<T>;
      results.push(...(data.value ?? []));
      const nextUri = data.continuationUri;
      url = nextUri && isSafeNextUrl(nextUri, BASE_URL) ? nextUri : undefined;
      pages++;
    }

    return results;
  }

  // ─── Internal helpers — Power BI REST API ─────────────────────────────────

  /** Single-page request against the Power BI REST API (different base URL + scope). */
  private async requestPbi<T>(
    tenantId: string,
    path: string,
    options?: { method?: string; body?: string },
  ): Promise<T> {
    const url = `${POWERBI_BASE_URL}${path}`;

    const response = await this.authedFetch(
      tenantId,
      POWERBI_SCOPE,
      url,
      `[PBI] ${path.split('?')[0]}`,
      {
        method: options?.method,
        body: options?.body,
        json: true,
      },
    );

    if (!response.ok) {
      throw new Error(`Power BI API error ${response.status} on ${path.split('?')[0]}`);
    }

    return response.json() as Promise<T>;
  }

  /** Paginated fetch against the Power BI REST API (OData @odata.nextLink). */
  private async listAllPbi<T>(tenantId: string, path: string): Promise<T[]> {
    const MAX_PAGES = 20;
    const MAX_ITEMS = 5_000;

    const results: T[] = [];
    let url: string | undefined = `${POWERBI_BASE_URL}${path}`;
    let pages = 0;

    while (url) {
      if (pages >= MAX_PAGES || results.length >= MAX_ITEMS) break;

      // Token is re-read on each page (from cache) so a long pagination
      // sequence can't outlive it
      const response = await this.authedFetch(
        tenantId,
        POWERBI_SCOPE,
        url,
        `[PBI] ${path.split('?')[0]}`,
      );

      if (!response.ok) {
        throw new Error(`Power BI API error ${response.status} on ${path.split('?')[0]}`);
      }

      const data = (await response.json()) as PbiListResponse<T>;
      results.push(...(data.value ?? []));
      const nextLink = data['@odata.nextLink'];
      url = nextLink && isSafeNextUrl(nextLink, POWERBI_BASE_URL) ? nextLink : undefined;
      pages++;
    }

    return results;
  }

  // ─── Run-mapping helpers ──────────────────────────────────────────────────

  /** Maps Fabric jobs/instances items → PipelineRun[] (for data pipelines). */
  private mapRuns(items: FabricRun[], itemId: string): PipelineRun[] {
    const runs = items.map((r) => {
      const startIso = r.startTimeUtc ? asUtcIso(r.startTimeUtc) : undefined;
      const endIso = r.endTimeUtc ? asUtcIso(r.endTimeUtc) : undefined;
      const start = startIso ? new Date(startIso).getTime() : undefined;
      const end = endIso ? new Date(endIso).getTime() : undefined;
      const durationMs = start !== undefined && end !== undefined ? end - start : undefined;

      return {
        id: r.id,
        pipelineId: itemId,
        runId: r.id,
        status: this.normalizeStatus(r.status),
        startTime: startIso,
        endTime: endIso,
        durationMs,
        errorMessage: r.failureReason?.message,
      };
    });

    runs.sort((a, b) => (b.startTime ?? '').localeCompare(a.startTime ?? ''));
    return runs;
  }

  /** Maps Power BI refresh history items → PipelineRun[] (for semantic models).
   *  Different field names: startTime/endTime (no Utc suffix),
   *  requestId (GUID), serviceExceptionJson (JSON string). */
  private mapRefreshHistory(items: PbiRefreshItem[], modelId: string): PipelineRun[] {
    const runs = items.map((r) => {
      const startIso = r.startTime ? asUtcIso(r.startTime) : undefined;
      const endIso = r.endTime ? asUtcIso(r.endTime) : undefined;
      const start = startIso ? new Date(startIso).getTime() : undefined;
      const end = endIso ? new Date(endIso).getTime() : undefined;
      const durationMs = start !== undefined && end !== undefined ? end - start : undefined;

      // Parse error from serviceExceptionJson (JSON-encoded string)
      let errorMessage: string | undefined;
      if (r.serviceExceptionJson) {
        try {
          const exc = JSON.parse(r.serviceExceptionJson);
          errorMessage = exc.errorDescription ?? exc.message ?? exc.errorCode ?? 'Unknown error';
        } catch {
          // Raw JSON is malformed — expose a safe summary instead of the raw string
          errorMessage = 'Refresh failed (unparseable error details)';
        }
      }

      const runId = r.requestId ?? String(r.id);

      return {
        id: runId,
        pipelineId: modelId,
        runId,
        status: this.normalizeStatus(r.status),
        startTime: startIso,
        endTime: endIso,
        durationMs,
        errorMessage,
      };
    });

    runs.sort((a, b) => (b.startTime ?? '').localeCompare(a.startTime ?? ''));
    return runs;
  }

  // ─── Public API — Fabric (workspaces, pipelines) ──────────────────────────

  async getWorkspaces(tenantId: string): Promise<Workspace[]> {
    const items = await this.listAll<FabricWorkspace>(tenantId, '/workspaces');
    return items
      .filter((w) => w.type !== 'Personal')
      .map((w) => ({
        id: w.id,
        displayName: w.displayName,
        tenantId,
      }));
  }

  async getPipelines(tenantId: string, workspaceId: string): Promise<Pipeline[]> {
    assertUuids(workspaceId);
    const items = await this.listAll<FabricPipeline>(
      tenantId,
      `/workspaces/${workspaceId}/dataPipelines`,
    );
    return items.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      workspaceId,
      workspaceName: '',
      tenantId,
      itemType: 'pipeline' as const,
    }));
  }

  async getSemanticModels(tenantId: string, workspaceId: string): Promise<Pipeline[]> {
    assertUuids(workspaceId);
    const items = await this.listAll<FabricPipeline>(
      tenantId,
      `/workspaces/${workspaceId}/semanticModels`,
    );
    return items.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      workspaceId,
      workspaceName: '',
      tenantId,
      itemType: 'semanticModel' as const,
    }));
  }

  async getNotebooks(tenantId: string, workspaceId: string): Promise<Pipeline[]> {
    assertUuids(workspaceId);
    const items = await this.listAll<FabricPipeline>(
      tenantId,
      `/workspaces/${workspaceId}/notebooks`,
    );
    return items.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      workspaceId,
      workspaceName: '',
      tenantId,
      itemType: 'notebook' as const,
    }));
  }

  async getCopyJobs(tenantId: string, workspaceId: string): Promise<Pipeline[]> {
    assertUuids(workspaceId);
    const items = await this.listAll<FabricPipeline>(
      tenantId,
      `/workspaces/${workspaceId}/copyJobs`,
    );
    return items.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      workspaceId,
      workspaceName: '',
      tenantId,
      itemType: 'copyJob' as const,
    }));
  }

  /** dbt jobs (preview) have no dedicated list endpoint — filtered from the
   *  generic Items API. GET /workspaces/{wsId}/items?type=DataBuildToolJob */
  async getDbtJobs(tenantId: string, workspaceId: string): Promise<Pipeline[]> {
    assertUuids(workspaceId);
    const items = await this.listAll<FabricPipeline>(
      tenantId,
      `/workspaces/${workspaceId}/items?type=DataBuildToolJob`,
    );
    return items.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      workspaceId,
      workspaceName: '',
      tenantId,
      itemType: 'dbtJob' as const,
    }));
  }

  // ─── Pipeline runs (Fabric jobs/instances) ────────────────────────────────

  async getPipelineRuns(
    tenantId: string,
    workspaceId: string,
    pipelineId: string,
  ): Promise<PipelineRun[]> {
    assertUuids(workspaceId, pipelineId);
    const path = `/workspaces/${workspaceId}/dataPipelines/${pipelineId}/jobs/instances`;
    const items = await this.listAll<FabricRun>(tenantId, path);
    return this.mapRuns(items, pipelineId);
  }

  /** Fetches only the first page of runs and returns the most recent one. */
  async getLastPipelineRun(
    tenantId: string,
    workspaceId: string,
    pipelineId: string,
  ): Promise<PipelineRun | undefined> {
    assertUuids(workspaceId, pipelineId);
    const path = `/workspaces/${workspaceId}/dataPipelines/${pipelineId}/jobs/instances`;
    const data = await this.request<FabricListResponse<FabricRun>>(tenantId, path);
    const items = data.value ?? [];
    if (items.length === 0) return undefined;
    return this.mapRuns(items, pipelineId)[0];
  }

  /** Returns the new job instance ID (or 'triggered' when the API returns 202 with no body). */
  async triggerPipeline(
    tenantId: string,
    workspaceId: string,
    pipelineId: string,
  ): Promise<string> {
    assertUuids(workspaceId, pipelineId);
    const path = `/workspaces/${workspaceId}/dataPipelines/${pipelineId}/jobs/instances?jobType=Pipeline`;
    const url = `${BASE_URL}${path}`;

    const response = await this.authedFetch(tenantId, FABRIC_SCOPE, url, path.split('?')[0], {
      method: 'POST',
      body: '{}',
      json: true,
    });

    if (!response.ok) {
      throw new Error(`Fabric API error ${response.status} on ${path.split('?')[0]}`);
    }

    // 202 Accepted — body may contain the job instance id or be empty
    try {
      const body = (await response.json()) as { id?: string };
      return body.id ?? 'triggered';
    } catch {
      return 'triggered';
    }
  }

  // ─── Notebook runs (Fabric jobs/instances) ────────────────────────────────

  /** Full run history for a notebook. Notebooks expose their Spark job runs
   *  through the generic items jobs/instances endpoint (same shape as pipelines). */
  async getNotebookRuns(
    tenantId: string,
    workspaceId: string,
    notebookId: string,
  ): Promise<PipelineRun[]> {
    assertUuids(workspaceId, notebookId);
    const path = `/workspaces/${workspaceId}/items/${notebookId}/jobs/instances`;
    const items = await this.listAll<FabricRun>(tenantId, path);
    return this.mapRuns(items, notebookId);
  }

  /** Fetches only the first page of notebook runs and returns the most recent one. */
  async getLastNotebookRun(
    tenantId: string,
    workspaceId: string,
    notebookId: string,
  ): Promise<PipelineRun | undefined> {
    assertUuids(workspaceId, notebookId);
    const path = `/workspaces/${workspaceId}/items/${notebookId}/jobs/instances`;
    const data = await this.request<FabricListResponse<FabricRun>>(tenantId, path);
    const items = data.value ?? [];
    if (items.length === 0) return undefined;
    return this.mapRuns(items, notebookId)[0];
  }

  /** Triggers an on-demand notebook run. Returns the new job instance ID
   *  (or 'triggered' when the API returns 202 with no body). */
  async triggerNotebook(
    tenantId: string,
    workspaceId: string,
    notebookId: string,
  ): Promise<string> {
    assertUuids(workspaceId, notebookId);
    const path = `/workspaces/${workspaceId}/items/${notebookId}/jobs/instances?jobType=RunNotebook`;
    const url = `${BASE_URL}${path}`;

    const response = await this.authedFetch(tenantId, FABRIC_SCOPE, url, path.split('?')[0], {
      method: 'POST',
      body: '{}',
      json: true,
    });

    if (!response.ok) {
      throw new Error(`Fabric API error ${response.status} on ${path.split('?')[0]}`);
    }

    try {
      const body = (await response.json()) as { id?: string };
      return body.id ?? 'triggered';
    } catch {
      return 'triggered';
    }
  }

  // ─── Copy Job runs (Fabric jobs/instances) ────────────────────────────────

  /** Full run history for a Copy Job, via the generic items jobs/instances endpoint
   *  (same shape as pipelines/notebooks). */
  async getCopyJobRuns(
    tenantId: string,
    workspaceId: string,
    copyJobId: string,
  ): Promise<PipelineRun[]> {
    assertUuids(workspaceId, copyJobId);
    const path = `/workspaces/${workspaceId}/items/${copyJobId}/jobs/instances`;
    const items = await this.listAll<FabricRun>(tenantId, path);
    return this.mapRuns(items, copyJobId);
  }

  /** Fetches only the first page of Copy Job runs and returns the most recent one. */
  async getLastCopyJobRun(
    tenantId: string,
    workspaceId: string,
    copyJobId: string,
  ): Promise<PipelineRun | undefined> {
    assertUuids(workspaceId, copyJobId);
    const path = `/workspaces/${workspaceId}/items/${copyJobId}/jobs/instances`;
    const data = await this.request<FabricListResponse<FabricRun>>(tenantId, path);
    const items = data.value ?? [];
    if (items.length === 0) return undefined;
    return this.mapRuns(items, copyJobId)[0];
  }

  /** Triggers an on-demand Copy Job run. Returns the new job instance ID
   *  (or 'triggered' when the API returns 202 with no body).
   *  Unlike pipelines/notebooks, Copy Jobs use jobType=Execute. */
  async triggerCopyJob(tenantId: string, workspaceId: string, copyJobId: string): Promise<string> {
    assertUuids(workspaceId, copyJobId);
    const path = `/workspaces/${workspaceId}/items/${copyJobId}/jobs/instances?jobType=Execute`;
    const url = `${BASE_URL}${path}`;

    const response = await this.authedFetch(tenantId, FABRIC_SCOPE, url, path.split('?')[0], {
      method: 'POST',
      body: '{}',
      json: true,
    });

    if (!response.ok) {
      throw new Error(`Fabric API error ${response.status} on ${path.split('?')[0]}`);
    }

    try {
      const body = (await response.json()) as { id?: string };
      return body.id ?? 'triggered';
    } catch {
      return 'triggered';
    }
  }

  // ─── dbt Job runs (Fabric jobs/instances, read-only — preview) ────────────

  /** Full run history for a dbt Job, via the generic items jobs/instances endpoint.
   *  dbt jobs are preview-only and cannot be triggered via the REST API — this
   *  is read-only monitoring of runs started by the built-in Fabric schedule. */
  async getDbtJobRuns(
    tenantId: string,
    workspaceId: string,
    dbtJobId: string,
  ): Promise<PipelineRun[]> {
    assertUuids(workspaceId, dbtJobId);
    const path = `/workspaces/${workspaceId}/items/${dbtJobId}/jobs/instances`;
    const items = await this.listAll<FabricRun>(tenantId, path);
    return this.mapRuns(items, dbtJobId);
  }

  /** Fetches only the first page of dbt Job runs and returns the most recent one. */
  async getLastDbtJobRun(
    tenantId: string,
    workspaceId: string,
    dbtJobId: string,
  ): Promise<PipelineRun | undefined> {
    assertUuids(workspaceId, dbtJobId);
    const path = `/workspaces/${workspaceId}/items/${dbtJobId}/jobs/instances`;
    const data = await this.request<FabricListResponse<FabricRun>>(tenantId, path);
    const items = data.value ?? [];
    if (items.length === 0) return undefined;
    return this.mapRuns(items, dbtJobId)[0];
  }

  // ─── Semantic model refreshes (Power BI REST API) ─────────────────────────

  /** Full refresh history via Power BI REST API.
   *  GET https://api.powerbi.com/v1.0/myorg/groups/{wsId}/datasets/{modelId}/refreshes */
  async getSemanticModelRuns(
    tenantId: string,
    workspaceId: string,
    modelId: string,
  ): Promise<PipelineRun[]> {
    assertUuids(workspaceId, modelId);
    const path = `/groups/${workspaceId}/datasets/${modelId}/refreshes`;
    const items = await this.listAllPbi<PbiRefreshItem>(tenantId, path);
    return this.mapRefreshHistory(items, modelId);
  }

  /** Fetches only the most recent refresh (single page, $top=1). */
  async getLastSemanticModelRun(
    tenantId: string,
    workspaceId: string,
    modelId: string,
  ): Promise<PipelineRun | undefined> {
    assertUuids(workspaceId, modelId);
    const path = `/groups/${workspaceId}/datasets/${modelId}/refreshes?$top=1`;
    const data = await this.requestPbi<PbiListResponse<PbiRefreshItem>>(tenantId, path);
    const items = data.value ?? [];
    if (items.length === 0) return undefined;
    return this.mapRefreshHistory(items, modelId)[0];
  }

  /** Triggers a semantic model refresh via Power BI REST API.
   *  POST returns 202 Accepted. */
  async triggerSemanticModelRefresh(
    tenantId: string,
    workspaceId: string,
    modelId: string,
  ): Promise<string> {
    assertUuids(workspaceId, modelId);
    const url = `${POWERBI_BASE_URL}/groups/${workspaceId}/datasets/${modelId}/refreshes`;

    const response = await this.authedFetch(
      tenantId,
      POWERBI_SCOPE,
      url,
      '[PBI] /groups/.../datasets/.../refreshes',
      { method: 'POST', body: JSON.stringify({ notifyOption: 'NoNotification' }), json: true },
    );

    if (!response.ok) {
      throw new Error(`Power BI API error ${response.status} on refresh trigger`);
    }

    // 202 Accepted — body may contain requestId or be empty
    try {
      const body = (await response.json()) as { requestId?: string };
      return body.requestId ?? 'triggered';
    } catch {
      return 'triggered';
    }
  }

  // ─── Schedules ────────────────────────────────────────────────────────────

  /** Fetches the job schedules for a Fabric item under a given job type and
   *  computes the next run. GET /workspaces/{wsId}/items/{itemId}/jobs/{jobType}/schedules
   *  Returns undefined when no schedule exists (or on a non-fatal error). */
  private async getItemSchedule(
    tenantId: string,
    workspaceId: string,
    itemId: string,
    jobType: string,
  ): Promise<ScheduleInfo | undefined> {
    assertUuids(workspaceId, itemId);
    interface RawSchedule {
      id: string;
      enabled: boolean;
      configuration?: {
        type?: string;
        interval?: number;
        times?: string[];
        weekdays?: string[];
        startDateTime?: string;
        endDateTime?: string;
        localTimeZoneId?: string;
        // Monthly only —
        recurrence?: number;
        occurrence?: {
          occurrenceType?: string; // 'DayOfMonth' | 'OrdinalWeekday'
          dayOfMonth?: number;
          weekIndex?: string; // First|Second|Third|Fourth|Fifth
          weekday?: string; // English day name
        };
      };
    }
    const path = `/workspaces/${workspaceId}/items/${itemId}/jobs/${jobType}/schedules`;
    let data: FabricListResponse<RawSchedule>;
    try {
      data = await this.request<FabricListResponse<RawSchedule>>(tenantId, path);
    } catch (err) {
      console.warn(`[FabricPulse] Could not fetch schedule for item ${itemId}:`, err);
      return undefined;
    }

    const defs: ScheduleDef[] = (data.value ?? [])
      .filter((s) => s.configuration?.type)
      .map((s) => ({
        enabled: !!s.enabled,
        type: s.configuration!.type as ScheduleDef['type'],
        interval: s.configuration!.interval,
        times: s.configuration!.times,
        weekdays: s.configuration!.weekdays,
        startDateTime: s.configuration!.startDateTime,
        endDateTime: s.configuration!.endDateTime,
        localTimeZoneId: s.configuration!.localTimeZoneId,
        recurrence: s.configuration!.recurrence,
        dayOfMonth: s.configuration!.occurrence?.dayOfMonth,
        weekIndex: s.configuration!.occurrence?.weekIndex,
        ordinalWeekday: s.configuration!.occurrence?.weekday,
      }));

    return combineSchedules(defs);
  }

  /** Fetches the job schedules for a data pipeline and computes the next run.
   *  Returns undefined when the pipeline has no schedule (or on a non-fatal error). */
  async getPipelineSchedule(
    tenantId: string,
    workspaceId: string,
    pipelineId: string,
  ): Promise<ScheduleInfo | undefined> {
    return this.getItemSchedule(tenantId, workspaceId, pipelineId, 'Pipeline');
  }

  /** Fetches the job schedules for a notebook and computes the next run.
   *  Returns undefined when the notebook has no schedule (or on a non-fatal error). */
  async getNotebookSchedule(
    tenantId: string,
    workspaceId: string,
    notebookId: string,
  ): Promise<ScheduleInfo | undefined> {
    return this.getItemSchedule(tenantId, workspaceId, notebookId, 'RunNotebook');
  }

  /** Fetches the job schedules for a Copy Job and computes the next run.
   *  Returns undefined when the Copy Job has no schedule (or on a non-fatal error). */
  async getCopyJobSchedule(
    tenantId: string,
    workspaceId: string,
    copyJobId: string,
  ): Promise<ScheduleInfo | undefined> {
    return this.getItemSchedule(tenantId, workspaceId, copyJobId, 'Execute');
  }

  /** Fetches the job schedules for a dbt Job and computes the next run.
   *  dbt jobs are preview-only; the exact jobType string for schedules is
   *  unconfirmed against a live tenant — falls back to undefined (no "Next Run"
   *  shown) on error rather than throwing, same as the other schedule fetchers. */
  async getDbtJobSchedule(
    tenantId: string,
    workspaceId: string,
    dbtJobId: string,
  ): Promise<ScheduleInfo | undefined> {
    return this.getItemSchedule(tenantId, workspaceId, dbtJobId, 'Execute');
  }

  /** Fetches the Power BI refresh schedule for a semantic model and computes
   *  the next run. GET /groups/{wsId}/datasets/{modelId}/refreshSchedule
   *  Returns undefined when no schedule is configured (404) or on a non-fatal error. */
  async getSemanticModelSchedule(
    tenantId: string,
    workspaceId: string,
    modelId: string,
  ): Promise<ScheduleInfo | undefined> {
    assertUuids(workspaceId, modelId);
    const url = `${POWERBI_BASE_URL}/groups/${workspaceId}/datasets/${modelId}/refreshSchedule`;

    let response: import('node-fetch').Response;
    try {
      response = await this.authedFetch(
        tenantId,
        POWERBI_SCOPE,
        url,
        '[PBI] /groups/.../datasets/.../refreshSchedule',
      );
    } catch (err) {
      console.warn(`[FabricPulse] Could not fetch refresh schedule for model ${modelId}:`, err);
      return undefined;
    }

    // 404 — no scheduled refresh configured (common, and the case for DirectQuery models)
    if (response.status === 404) return undefined;
    if (!response.ok) {
      return undefined; // non-fatal — schedule is a best-effort enrichment
    }

    let data: { days?: string[]; times?: string[]; enabled?: boolean; localTimeZoneId?: string };
    try {
      data = (await response.json()) as typeof data;
    } catch {
      return undefined;
    }

    if (!data.days || data.days.length === 0) {
      // Schedule exists but has no days — surface "disabled" if explicitly off, else nothing.
      return data.enabled === false
        ? { enabled: false, summary: 'Refresh schedule disabled' }
        : undefined;
    }

    const def: ScheduleDef = {
      enabled: data.enabled ?? true,
      type: 'Weekly',
      weekdays: data.days,
      times: data.times && data.times.length ? data.times : ['00:00'],
      localTimeZoneId: data.localTimeZoneId,
    };
    return combineSchedules([def]);
  }

  // ─── Lakehouse API ──────────────────────────────────────────────────────────

  async getLakehouses(tenantId: string, workspaceId: string): Promise<Lakehouse[]> {
    assertUuids(workspaceId);
    interface FabricLakehouse {
      id: string;
      displayName: string;
      description?: string;
      properties?: {
        defaultSchema?: string;
        sqlEndpointProperties?: {
          id?: string;
          connectionString?: string;
          provisioningStatus?: string;
        };
      };
    }
    const items = await this.listAll<FabricLakehouse>(
      tenantId,
      `/workspaces/${workspaceId}/lakehouses`,
    );
    return items.map((lh) => ({
      id: lh.id,
      displayName: lh.displayName,
      description: lh.description,
      workspaceId,
      workspaceName: '',
      tenantId,
      sqlEndpointId: lh.properties?.sqlEndpointProperties?.id,
      connectionString: lh.properties?.sqlEndpointProperties?.connectionString,
      sqlEndpointStatus:
        (lh.properties?.sqlEndpointProperties
          ?.provisioningStatus as Lakehouse['sqlEndpointStatus']) ?? undefined,
      isSchemaEnabled: !!lh.properties?.defaultSchema,
      defaultSchema: lh.properties?.defaultSchema,
      isFavorite: false,
    }));
  }

  async getLakehouseTables(
    tenantId: string,
    workspaceId: string,
    lakehouseId: string,
  ): Promise<LakehouseTable[]> {
    assertUuids(workspaceId, lakehouseId);
    interface FabricTable {
      name: string;
      type: string;
      format: string;
      location: string;
    }
    // The List Tables API uses a different response shape: { data: [], continuationToken }
    // instead of the standard { value: [], continuationUri } used by other Fabric APIs.
    interface TablesResponse {
      data: FabricTable[];
      continuationToken?: string;
    }

    const results: FabricTable[] = [];
    const basePath = `/workspaces/${workspaceId}/lakehouses/${lakehouseId}/tables`;
    let continuationToken: string | undefined;
    let pages = 0;

    do {
      const qs = continuationToken
        ? `?continuationToken=${encodeURIComponent(continuationToken)}&maxResults=100`
        : '?maxResults=100';
      const data = await this.request<TablesResponse>(tenantId, `${basePath}${qs}`);
      results.push(...(data.data ?? []));
      continuationToken = data.continuationToken;
      pages++;
    } while (continuationToken && pages < 20);

    return results.map((t) => ({
      name: t.name,
      type: (t.type === 'External' ? 'External' : 'Managed') as LakehouseTable['type'],
      format: t.format,
      location: t.location,
    }));
  }

  /** Lists the immediate child paths of a OneLake directory via the ADLS Gen2
   *  DFS API. Used to enumerate schemas/tables in schema-enabled lakehouses,
   *  which the Fabric "List Tables" API does not support. */
  private async listOneLakePaths(
    tenantId: string,
    workspaceId: string,
    directory: string,
    recursive = false,
  ): Promise<{ name: string; isDirectory: boolean; contentLength: number }[]> {
    const results: { name: string; isDirectory: boolean; contentLength: number }[] = [];
    let continuation: string | undefined;
    let pages = 0;

    do {
      let url = `${ONELAKE_BASE}/${workspaceId}?resource=filesystem&recursive=${recursive}&directory=${directory}`;
      if (continuation) url += `&continuation=${encodeURIComponent(continuation)}`;

      const response = await this.authedFetch(tenantId, ONELAKE_SCOPE, url, 'onelake list paths');

      // 404 — the Tables folder (or schema) does not exist yet: treat as empty
      if (response.status === 404) return results;

      if (!response.ok) {
        let detail = '';
        try {
          const err = (await response.json()) as { error?: { message?: string } };
          detail = err.error?.message ?? '';
        } catch {
          /* ignore */
        }
        throw new Error(
          `OneLake API error ${response.status} listing tables${detail ? `: ${detail}` : ''}`,
        );
      }

      const data = (await response.json()) as {
        paths?: { name: string; isDirectory?: string; contentLength?: string }[];
      };
      for (const p of data.paths ?? []) {
        results.push({
          name: p.name,
          isDirectory: p.isDirectory === 'true',
          contentLength: Number(p.contentLength) || 0,
        });
      }
      continuation = response.headers.get('x-ms-continuation') || undefined;
      pages++;
    } while (continuation && pages < 50);

    return results;
  }

  /** Lists tables in a schema-enabled lakehouse by walking the OneLake directory
   *  structure (Tables/{schema}/{table}). The Fabric "List Tables" API does not
   *  support schema-enabled lakehouses. */
  async getSchemaLakehouseTables(
    tenantId: string,
    workspaceId: string,
    lakehouseId: string,
  ): Promise<LakehouseTable[]> {
    assertUuids(workspaceId, lakehouseId);
    const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? p;

    const schemaDirs = await this.listOneLakePaths(tenantId, workspaceId, `${lakehouseId}/Tables`);
    const schemas = schemaDirs.filter((d) => d.isDirectory).map((d) => baseName(d.name));

    const tables: LakehouseTable[] = [];
    for (const schema of schemas) {
      const tableDirs = await this.listOneLakePaths(
        tenantId,
        workspaceId,
        `${lakehouseId}/Tables/${encodeURIComponent(schema)}`,
      );
      for (const d of tableDirs) {
        if (!d.isDirectory) continue;
        tables.push({
          name: baseName(d.name),
          schema,
          type: 'Managed',
          format: 'delta',
          location: `${ONELAKE_BASE}/${workspaceId}/${d.name}`,
        });
      }
    }

    tables.sort(
      (a, b) => (a.schema ?? '').localeCompare(b.schema ?? '') || a.name.localeCompare(b.name),
    );
    return tables;
  }

  /** Computes the on-disk size of a lakehouse table by recursively summing the
   *  byte length of every file under its OneLake directory. This is the storage
   *  footprint (includes Delta file versions not yet vacuumed), not the logical
   *  table size. */
  async getTableSize(
    tenantId: string,
    workspaceId: string,
    lakehouseId: string,
    tableName: string,
    schema?: string,
  ): Promise<number> {
    assertUuids(workspaceId, lakehouseId);
    const directory = schema
      ? `${lakehouseId}/Tables/${encodeURIComponent(schema)}/${encodeURIComponent(tableName)}`
      : `${lakehouseId}/Tables/${encodeURIComponent(tableName)}`;
    const paths = await this.listOneLakePaths(tenantId, workspaceId, directory, true);
    return paths.reduce((sum, p) => sum + (p.isDirectory ? 0 : p.contentLength), 0);
  }

  // ─── Lineage API ────────────────────────────────────────────────────────────

  /** Lists the OneLake shortcuts of an item (lakehouse, KQL database…).
   *  GET /workspaces/{wsId}/items/{itemId}/shortcuts */
  async getShortcuts(
    tenantId: string,
    workspaceId: string,
    itemId: string,
  ): Promise<LakehouseShortcut[]> {
    assertUuids(workspaceId, itemId);
    interface FabricShortcut {
      name: string;
      path: string;
      target?: { type?: string } & Record<string, unknown>;
    }
    const raw = await this.listAll<FabricShortcut>(
      tenantId,
      `/workspaces/${workspaceId}/items/${itemId}/shortcuts`,
    );

    const shortcuts: LakehouseShortcut[] = [];
    for (const s of raw) {
      const target = parseShortcutTarget(s.target);
      const path = (s.path ?? '').replace(/^\/+/, '');
      if (target) shortcuts.push({ name: s.name, path, target });
    }
    return shortcuts;
  }

  /** Resolves an item id to its type and name; undefined when the signed-in user
   *  cannot read it (403) or it no longer exists (404) — a shortcut can outlive
   *  its target, and can point into a workspace the user has no role in. */
  async getItem(
    tenantId: string,
    workspaceId: string,
    itemId: string,
  ): Promise<FabricItemInfo | undefined> {
    assertUuids(workspaceId, itemId);
    const path = `/workspaces/${workspaceId}/items/${itemId}`;
    const response = await this.authedFetch(tenantId, FABRIC_SCOPE, `${BASE_URL}${path}`, path, {
      json: true,
    });
    if (response.status === 403 || response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Fabric API error ${response.status} on ${path}`);

    const item = (await response.json()) as {
      id: string;
      workspaceId?: string;
      type: string;
      displayName: string;
    };
    return {
      id: item.id,
      workspaceId: item.workspaceId ?? workspaceId,
      type: item.type,
      displayName: item.displayName,
    };
  }

  /** Reads where a mirrored database replicates from. The item's properties don't
   *  say — only its definition (mirroring.json) does, and Get Definition is a
   *  long-running operation, so this is the most expensive call of the lineage.
   *  Returns undefined when the definition is unreadable or has no source. */
  async getMirroredDatabaseSource(
    tenantId: string,
    workspaceId: string,
    mirrorId: string,
  ): Promise<MirrorSource | undefined> {
    assertUuids(workspaceId, mirrorId);
    const definition = await this.postLongRunning<{
      definition?: { parts?: { path?: string; payload?: string }[] };
    }>(tenantId, `/workspaces/${workspaceId}/mirroredDatabases/${mirrorId}/getDefinition`);

    const part = definition?.definition?.parts?.find((p) => p.path === 'mirroring.json');
    if (!part?.payload) return undefined;

    try {
      const json = JSON.parse(Buffer.from(part.payload, 'base64').toString('utf-8')) as {
        properties?: {
          source?: { type?: string; typeProperties?: { database?: string } };
        };
      };
      const source = json.properties?.source;
      if (!source?.type) return undefined;
      return { type: source.type, database: source.typeProperties?.database };
    } catch {
      return undefined;
    }
  }

  /** POST that may answer 200 with the result or 202 with an operation to poll.
   *  Gives up after LRO_MAX_WAIT_MS and returns undefined rather than hanging the
   *  caller: lineage treats a missing result as "unknown", not as a failure. */
  private async postLongRunning<T>(tenantId: string, path: string): Promise<T | undefined> {
    const LRO_MAX_WAIT_MS = 45_000;
    const response = await this.authedFetch(tenantId, FABRIC_SCOPE, `${BASE_URL}${path}`, path, {
      method: 'POST',
      json: true,
    });
    if (response.status === 200) return (await response.json()) as T;
    if (response.status !== 202) {
      throw new Error(`Fabric API error ${response.status} on ${path.split('?')[0]}`);
    }

    const location = response.headers.get('Location');
    if (!location || !isSafeNextUrl(location, BASE_URL)) return undefined;

    const deadline = Date.now() + LRO_MAX_WAIT_MS;
    let waitMs = (parseInt(response.headers.get('Retry-After') ?? '', 10) || 2) * 1000;
    while (Date.now() < deadline) {
      await sleep(Math.min(waitMs, 10_000));
      const poll = await this.authedFetch(tenantId, FABRIC_SCOPE, location, 'lro poll');
      if (!poll.ok) return undefined;
      const state = (await poll.json()) as { status?: string };
      if (state.status === 'Succeeded') {
        const result = await this.authedFetch(
          tenantId,
          FABRIC_SCOPE,
          `${location}/result`,
          'lro result',
        );
        return result.ok ? ((await result.json()) as T) : undefined;
      }
      if (state.status === 'Failed' || state.status === 'Cancelled') return undefined;
      waitMs = (parseInt(poll.headers.get('Retry-After') ?? '', 10) || 2) * 1000;
    }
    return undefined;
  }

  /** Trigger table maintenance on a specific table.
   *  POST returns 202 Accepted with a Location header for polling.
   *  Returns the operation ID or 'triggered'. */
  async triggerTableMaintenance(
    tenantId: string,
    workspaceId: string,
    lakehouseId: string,
    tableName: string,
    options?: {
      schemaName?: string;
      vOrder?: boolean;
      vacuum?: boolean;
      vacuumRetention?: string; // format: "d:hh:mm:ss"
    },
  ): Promise<{ jobInstanceId?: string; locationUrl?: string }> {
    assertUuids(workspaceId, lakehouseId);
    // Table/schema names go only into the JSON body (JSON.stringify handles
    // escaping, they never touch the URL) — just reject empty, over-long or
    // control-character values rather than restricting to SQL identifiers.
    const isValidName = (s: string): boolean => {
      if (s.length < 1 || s.length > 256) return false;
      for (let i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) < 0x20) return false; // reject control characters
      }
      return true;
    };
    if (!isValidName(tableName)) {
      throw new Error(`Invalid table name: ${tableName}`);
    }
    if (options?.schemaName && !isValidName(options.schemaName)) {
      throw new Error(`Invalid schema name: ${options.schemaName}`);
    }

    const path = `/workspaces/${workspaceId}/items/${lakehouseId}/jobs/TableMaintenance/instances`;
    const url = `${BASE_URL}${path}`;

    // Build execution data based on user choices
    const executionData: Record<string, unknown> = { tableName };
    if (options?.schemaName) {
      executionData.schemaName = options.schemaName;
    }

    // Optimize (bin-compaction + optional V-Order)
    const vOrder = options?.vOrder ?? true;
    executionData.optimizeSettings = { vOrder };

    // Vacuum (optional)
    if (options?.vacuum) {
      const vacuumSettings: Record<string, string> = {};
      if (options.vacuumRetention) {
        vacuumSettings.retentionPeriod = options.vacuumRetention;
      }
      executionData.vacuumSettings = vacuumSettings;
    }

    const body = JSON.stringify({ executionData });

    const response = await this.authedFetch(tenantId, FABRIC_SCOPE, url, path, {
      method: 'POST',
      body,
      json: true,
    });

    if (!response.ok) {
      let detail = '';
      try {
        const err = (await response.json()) as { message?: string; errorCode?: string };
        detail = err.message ?? err.errorCode ?? '';
      } catch {
        /* ignore */
      }
      throw new Error(
        `Fabric API error ${response.status} on table maintenance for "${tableName}"${detail ? `: ${detail}` : ''}`,
      );
    }

    // 202 Accepted — Location header contains the polling URL
    const locationUrl = response.headers.get('Location') ?? undefined;

    let jobInstanceId: string | undefined;
    try {
      const text = await response.text();
      if (text) {
        const result = JSON.parse(text) as { id?: string };
        jobInstanceId = result.id;
      }
    } catch {
      /* 202 may have empty body */
    }

    // Fall back to the jobInstanceId embedded in the Location URL
    if (!jobInstanceId && locationUrl) {
      const match = locationUrl.match(/instances\/([0-9a-f-]{36})/i);
      if (match) jobInstanceId = match[1];
    }

    return { jobInstanceId, locationUrl };
  }

  /** Poll a job instance status.
   *  GET /workspaces/{wsId}/items/{itemId}/jobs/instances/{jobInstanceId} */
  async getJobInstance(
    tenantId: string,
    workspaceId: string,
    itemId: string,
    jobInstanceId: string,
  ): Promise<{
    status: string;
    startTimeUtc?: string;
    endTimeUtc?: string;
    failureReason?: string;
  }> {
    assertUuids(workspaceId, itemId, jobInstanceId);
    const path = `/workspaces/${workspaceId}/items/${itemId}/jobs/instances/${jobInstanceId}`;
    const data = await this.request<{
      status: string;
      startTimeUtc?: string;
      endTimeUtc?: string;
      failureReason?: { message?: string; errorCode?: string } | null;
    }>(tenantId, path);

    return {
      status: data.status,
      startTimeUtc: data.startTimeUtc,
      endTimeUtc: data.endTimeUtc,
      failureReason: data.failureReason?.message ?? data.failureReason?.errorCode,
    };
  }

  // ─── Status normalization ─────────────────────────────────────────────────

  private normalizeStatus(raw: string): RunStatus {
    switch (raw?.toLowerCase()) {
      case 'succeeded':
      case 'completed':
        return 'Succeeded';
      case 'failed':
        return 'Failed';
      case 'inprogress':
      case 'in_progress':
      case 'running':
      case 'unknown':
        return 'InProgress'; // PBI uses "Unknown" for in-progress refreshes
      case 'cancelled':
      case 'canceled':
      case 'disabled':
        return 'Cancelled'; // PBI uses "Disabled" for disabled refresh schedules
      case 'queued':
      case 'dequeued':
        return 'Queued';
      default:
        return 'NotStarted';
    }
  }
}
