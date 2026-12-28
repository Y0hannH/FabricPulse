// @ts-check
/// <reference lib="dom" />
'use strict';

// ── VS Code API ───────────────────────────────────────────────────────────────
const vscode = acquireVsCodeApi();

// ── State ─────────────────────────────────────────────────────────────────────
/** @type {import('../models/types').LakehouseState} */
let state = {
  tenants: [],
  currentTenantId: '',
  workspaces: [],
  lakehouses: [],
  selectedWorkspaceId: '',
  expandedLakehouseId: '',
  tables: [],
  isLoading: false,
};

const localFilter = {
  text: '',
  favoritesOnly: false,
};

const sort = { col: 'name', dir: 1 };

/** Table keys (schema.name) whose on-disk size is currently being computed. */
const computingSizes = new Set();

/** Local filter for the tables panel. */
const tableFilter = { text: '' };

/** Overview state — set when overviewReady arrives. */
let overviewLhId = '';
let overviewTables = /** @type {any[]} */ ([]);
let overviewVisibleCount = 15;
let overviewComputing = false;
let overviewBatchDone = 0;
let overviewBatchTotal = 0;
let overviewSchemaFilter = '';
let overviewTableFilter  = '';
/** @type {Set<string>} Keys (schema.name or name) currently being size-refreshed. */
const overviewRefreshingKeys = new Set();
/** Latest bulk maintenance progress for the open Overview (null: none to show). */
let overviewBulk = /** @type {any} */ (null);
/** Maintenance-health bucket the table list is filtered on ('' = largest tables). */
let overviewMaintFilter = '';
let overviewRenderScheduled = false;

/** Lineage state for the open lineage modal (graph is null while scanning). */
const lineage = { lhId: '', scanned: 0, graph: /** @type {any} */ (null), selectedEdge: -1, centered: false };

/** User-resized height of the tables panel, kept across expand/collapse. */
let tablesPanelHeight = '40vh';

// ── DOM refs ──────────────────────────────────────────────────────────────────
const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

const dom = {
  tenantSelect:      /** @type {HTMLSelectElement} */ ($('tenant-select')),
  wsPicker:          $('ws-picker'),
  wsPickerToggle:    /** @type {HTMLButtonElement} */ ($('ws-picker-toggle')),
  wsPickerLabel:     $('ws-picker-label'),
  wsPickerDropdown:  $('ws-picker-dropdown'),
  wsPickerSearch:    /** @type {HTMLInputElement}  */ ($('ws-picker-search')),
  wsPickerList:      $('ws-picker-list'),
  filterInput:       /** @type {HTMLInputElement}  */ ($('filter-input')),
  clearFilter:       $('btn-clear-filter'),
  favoritesOnly:     /** @type {HTMLInputElement}  */ ($('favorites-only')),
  btnRefresh:        $('btn-refresh'),
  loadingBar:        $('loading-bar'),
  toast:             $('toast'),
  emptyTenants:      $('empty-tenants'),
  tableWrap:         $('table-wrap'),
  tbody:             $('lakehouse-tbody'),
  noResults:         $('no-results'),
  tablesPanel:       $('tables-panel'),
  tablesTitle:       $('tables-title'),
  tablesTbody:       $('tables-tbody'),
  noTables:          $('no-tables'),
  btnCloseTables:    $('btn-close-tables'),
  tablesSplitter:    $('tables-splitter'),
  tablesFilter:      /** @type {HTMLInputElement}  */ ($('tables-filter')),
  clearTablesFilter: $('btn-clear-tables-filter'),
};

// ── Message bus ───────────────────────────────────────────────────────────────
window.addEventListener('message', (/** @type {MessageEvent} */ ev) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'updateState': {
      // Clear table filter when a different lakehouse is expanded
      if (msg.state.expandedLakehouseId !== state.expandedLakehouseId) {
        tableFilter.text = '';
        dom.tablesFilter.value = '';
        dom.clearTablesFilter.style.display = 'none';
      }
      state = msg.state;
      render();
      break;
    }
    case 'toast':
      showToast(msg.message, msg.level ?? 'info');
      break;
    case 'sizeComputed':
      computingSizes.delete(msg.schemaName ? `${msg.schemaName}.${msg.tableName}` : msg.tableName);
      renderTablesPanel();
      break;
    case 'overviewReady':
      overviewLhId = msg.lakehouseId;
      overviewTables = msg.allTables;
      overviewVisibleCount = 15;
      overviewComputing = false;
      overviewBatchDone = 0;
      overviewBatchTotal = 0;
      overviewSchemaFilter = '';
      overviewTableFilter  = '';
      overviewRefreshingKeys.clear();
      overviewBulk = null;        // re-sent by the extension if a run is active
      overviewMaintFilter = '';
      renderOverviewModal();
      break;
    case 'overviewBatchProgress': {
      if (msg.tableKey) {
        const t = overviewTables.find(tb => tableKey(tb) === msg.tableKey);
        if (t && msg.sizeBytes >= 0) t.sizeBytes = msg.sizeBytes;
        overviewRefreshingKeys.delete(msg.tableKey);
      }
      overviewBatchDone = msg.done;
      overviewBatchTotal = msg.total;
      if (msg.cancelled || msg.done >= msg.total) overviewComputing = false;
      // A cancelled "Refresh all" never reports the tables it skipped, so their
      // ⏳ would otherwise stay up for good.
      if (msg.cancelled) overviewRefreshingKeys.clear();
      scheduleOverviewRender();
      break;
    }
    case 'lineageProgress':
      if (msg.lakehouseId !== lineage.lhId || lineage.graph) break;
      lineage.scanned = msg.scanned;
      renderLineageModal();
      break;
    case 'lineageReady':
      if (msg.lakehouseId !== lineage.lhId) break;
      lineage.graph = msg.graph;
      lineage.selectedEdge = -1;
      renderLineageModal();
      break;
    case 'bulkMaintenanceProgress':
      if (msg.progress.lakehouseId !== overviewLhId) break;
      overviewBulk = msg.progress;
      scheduleOverviewRender();
      break;
    case 'maintenanceStatus': {
      // Every status change of a followed job — so "Last maint." moves on its own
      // instead of needing the Overview to be closed and reopened.
      if (msg.lakehouseId !== overviewLhId) break;
      const t = overviewTables.find(tb => tableKey(tb) === msg.tableKey);
      if (!t) break;
      t.maintenanceStatus = msg.status;
      t.lastMaintenanceAt = msg.at;
      t.maintenanceError = msg.failureReason;
      scheduleOverviewRender();
      break;
    }
  }
});

function post(/** @type {any} */ msg) {
  vscode.postMessage(msg);
}

// ── Render ────────────────────────────────────────────────────────────────────
function render() {
  dom.loadingBar.classList.toggle('hidden', !state.isLoading);
  renderToolbar();
  renderLakehouseTable();
  renderTablesPanel();
}

function renderToolbar() {
  // Tenant select
  dom.tenantSelect.innerHTML = '';
  if (state.tenants.length === 0) {
    dom.tenantSelect.innerHTML = '<option value="">— No tenants —</option>';
  } else {
    state.tenants.forEach(t => {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name;
      opt.selected = t.id === state.currentTenantId;
      dom.tenantSelect.appendChild(opt);
    });
  }

  // Workspace label
  const selWs = state.workspaces.find(w => w.id === state.selectedWorkspaceId);
  dom.wsPickerLabel.textContent = selWs ? selWs.displayName : 'All workspaces';

  dom.filterInput.value = localFilter.text;
  dom.favoritesOnly.checked = localFilter.favoritesOnly;
  dom.clearFilter.style.display = localFilter.text ? 'block' : 'none';
}

// ── Table filter ──────────────────────────────────────────────────────────────
function getVisibleTables() {
  if (!tableFilter.text) return state.tables;
  const needle = tableFilter.text.toLowerCase();
  return state.tables.filter(t => {
    const full = t.schema ? `${t.schema}.${t.name}` : t.name;
    return full.toLowerCase().includes(needle);
  });
}

// ── Filtering & sorting ───────────────────────────────────────────────────────
function getVisible() {
  let list = state.lakehouses.slice();

  if (localFilter.text) {
    const needle = localFilter.text.toLowerCase();
    list = list.filter(lh =>
      lh.displayName.toLowerCase().includes(needle) ||
      lh.workspaceName.toLowerCase().includes(needle)
    );
  }
  if (localFilter.favoritesOnly) {
    list = list.filter(lh => lh.isFavorite);
  }

  list.sort((a, b) => {
    switch (sort.col) {
      case 'name':      return a.displayName.localeCompare(b.displayName) * sort.dir;
      case 'workspace': return a.workspaceName.localeCompare(b.workspaceName) * sort.dir;
      default: return 0;
    }
  });

  return list;
}

// ── Lakehouse table rendering ─────────────────────────────────────────────────
function renderLakehouseTable() {
  updateSortArrows();

  if (state.tenants.length === 0) {
    dom.emptyTenants.classList.remove('hidden');
    dom.tableWrap.classList.add('hidden');
    return;
  }
  dom.emptyTenants.classList.add('hidden');
  dom.tableWrap.classList.remove('hidden');

  const visible = getVisible();

  if (visible.length === 0 && !state.isLoading) {
    dom.tbody.innerHTML = '';
    dom.noResults.classList.remove('hidden');
    return;
  }
  dom.noResults.classList.add('hidden');

  const newHtml = visible.map(buildLakehouseRow).join('');
  if (dom.tbody.innerHTML !== newHtml) {
    dom.tbody.innerHTML = newHtml;
    attachLakehouseListeners();
  }
}

function buildLakehouseRow(/** @type {any} */ lh) {
  const isExpanded = lh.id === state.expandedLakehouseId;
  const sqlStatusClass = lh.sqlEndpointStatus === 'Success' ? 'status-succeeded'
    : lh.sqlEndpointStatus === 'Failed' ? 'status-failed'
    : lh.sqlEndpointStatus === 'InProgress' ? 'status-inprogress'
    : 'muted';
  const sqlStatusLabel = lh.sqlEndpointStatus ?? '—';
  const connStr = lh.connectionString ?? '';
  const schemaBadge = lh.isSchemaEnabled
    ? `<span class="item-type-badge item-type-model" title="Schema-enabled (${esc(lh.defaultSchema || 'dbo')})">Schema</span>`
    : '';

  // Show cached table count even when collapsed
  const tableCount = isExpanded
    ? state.tables.length
    : (lh.tableCount != null ? lh.tableCount : null);

  const expandTitle = isExpanded ? 'Hide tables' : 'Show tables';
  const tablesLabel = tableCount != null
    ? `${tableCount} table${tableCount === 1 ? '' : 's'}`
    : 'Show tables';

  return `
<tr data-lhid="${esc(lh.id)}" data-wsid="${esc(lh.workspaceId)}" class="${isExpanded ? 'row-expanded' : ''}">
  <td class="col-star">
    <button class="star-btn ${lh.isFavorite ? 'starred' : ''}"
            data-action="star"
            title="${lh.isFavorite ? 'Remove from favorites' : 'Add to favorites'}">
      ${lh.isFavorite ? '★' : '☆'}
    </button>
  </td>
  <td class="col-name">
    <span class="pipeline-name" title="${esc(lh.displayName)}">${esc(lh.displayName)}</span>
    ${schemaBadge}
    ${lh.description ? `<span class="muted text-xs" title="${esc(lh.description)}"> — ${esc(truncate(lh.description, 50))}</span>` : ''}
  </td>
  <td class="col-workspace muted" title="${esc(lh.workspaceName)}">${esc(lh.workspaceName)}</td>
  <td class="col-sql-status">
    <span class="status-badge ${sqlStatusClass}">${esc(sqlStatusLabel)}</span>
  </td>
  <td class="col-tables-count">
    <button class="tables-toggle" data-action="expand" title="${expandTitle}">
      <span class="tables-toggle-chevron">${isExpanded ? '▾' : '▸'}</span>
      <span>${esc(tablesLabel)}</span>
    </button>
  </td>
  <td class="col-actions-lh">
    <div class="actions" style="opacity:1;position:static">
      <button class="action-btn" data-action="overview" title="Lakehouse overview — top tables, sizes, health">📊</button>
      <button class="action-btn" data-action="lineage" title="Lineage — shortcut and mirroring sources">🕸️</button>
      ${lh.isSchemaEnabled ? `<button class="action-btn" data-action="manual-maint" data-schema="${esc(lh.defaultSchema || 'dbo')}" title="Run maintenance (manual table name)">🔧</button>` : ''}
      ${connStr ? `<button class="action-btn" data-action="copy-conn" data-conn="${esc(connStr)}" title="Copy SQL connection string">📋</button>` : ''}
      <button class="action-btn" data-action="portal" title="Open in Fabric portal">🔗</button>
    </div>
  </td>
</tr>`;
}

function attachLakehouseListeners() {
  dom.tbody.querySelectorAll('tr').forEach(row => {
    row.addEventListener('click', handleLakehouseClick);
  });
}

function handleLakehouseClick(/** @type {MouseEvent} */ e) {
  const target = /** @type {HTMLElement} */ (e.target);
  const btn = /** @type {HTMLElement|null} */ (target.closest('[data-action]'));
  if (!btn) return;
  const action = btn.dataset.action;

  const tr = /** @type {HTMLElement} */ (btn.closest('tr'));
  const lhid = tr.dataset.lhid ?? '';
  const wsid = tr.dataset.wsid ?? '';

  switch (action) {
    case 'star':
      post({ type: 'toggleFavorite', lakehouseId: lhid, workspaceId: wsid });
      btn.classList.toggle('starred');
      btn.textContent = btn.classList.contains('starred') ? '★' : '☆';
      break;

    case 'expand':
      post({ type: 'expandLakehouse', lakehouseId: lhid, workspaceId: wsid });
      break;

    case 'overview':
      openOverviewModal(lhid, wsid);
      break;

    case 'lineage':
      openLineageModal(lhid, wsid);
      break;

    case 'copy-conn':
      post({ type: 'copyConnectionString', connectionString: btn.dataset.conn ?? '' });
      break;

    case 'manual-maint':
      openManualMaintenanceModal(lhid, wsid, btn.dataset.schema ?? 'dbo');
      break;

    case 'portal':
      post({ type: 'openInFabric', lakehouseId: lhid, workspaceId: wsid, tenantId: state.currentTenantId });
      break;
  }
}

// ── Tables panel rendering ────────────────────────────────────────────────────
function renderTablesPanel() {
  if (!state.expandedLakehouseId) {
    dom.tablesPanel.classList.add('hidden');
    dom.tablesSplitter.classList.add('hidden');
    return;
  }

  dom.tablesPanel.classList.remove('hidden');
  dom.tablesSplitter.classList.remove('hidden');
  dom.tablesPanel.style.height = tablesPanelHeight;
  const lh = state.lakehouses.find(l => l.id === state.expandedLakehouseId);
  const total = state.tables.length;
  const visible = getVisibleTables();
  dom.tablesTitle.textContent = lh
    ? `Tables — ${lh.displayName}${tableFilter.text ? ` (${visible.length}/${total})` : ` (${total})`}`
    : 'Tables';

  if (state.tables.length === 0 && !state.isLoading) {
    dom.tablesTbody.innerHTML = '';
    dom.noTables.classList.remove('hidden');
    dom.noTables.textContent = 'No tables found in this lakehouse.';
    return;
  }
  if (visible.length === 0 && !state.isLoading) {
    dom.tablesTbody.innerHTML = '';
    dom.noTables.classList.remove('hidden');
    dom.noTables.textContent = 'No tables match the search.';
    return;
  }
  dom.noTables.classList.add('hidden');

  const html = visible.map(t => buildTableRow(t, state.expandedLakehouseId, lh?.workspaceId ?? '')).join('');
  if (dom.tablesTbody.innerHTML !== html) {
    dom.tablesTbody.innerHTML = html;
    attachTableListeners();
  }
}

function buildTableRow(/** @type {any} */ t, /** @type {string} */ lhid, /** @type {string} */ wsid) {
  const typeBadge = t.type === 'External'
    ? '<span class="item-type-badge item-type-model">External</span>'
    : '<span class="item-type-badge item-type-pipeline">Managed</span>';

  const maintDate = t.lastMaintenanceAt ? formatRelative(t.lastMaintenanceAt) : '—';
  const maintStatus = t.maintenanceStatus ?? '';
  // Color based on job status
  const maintClass = maintStatus.includes('Failed') ? 'status-failed'
    : maintStatus.includes('Completed') ? 'status-succeeded'
    : maintStatus.includes('InProgress') ? 'status-inprogress'
    : maintStatus.includes('Cancelled') ? 'muted'
    : maintStatus ? 'rate-mid' : '';

  const key = tableKey(t);
  const sizeCell = computingSizes.has(key)
    ? '<span class="muted">…</span>'
    : t.sizeBytes != null
      ? `<button class="size-btn" data-action="calc-size" title="${esc(String(t.sizeBytes))} bytes — click to recompute">${esc(formatBytes(t.sizeBytes))}</button>`
      : '<button class="action-btn" data-action="calc-size" title="Compute on-disk size">📐</button>';

  return `
<tr data-lhid="${esc(lhid)}" data-wsid="${esc(wsid)}" data-tname="${esc(t.name)}" data-schema="${esc(t.schema ?? '')}">
  <td class="col-tbl-name">
    ${t.schema ? `<span class="muted text-xs">${esc(t.schema)}.</span>` : ''}<span class="pipeline-name" title="${esc((t.schema ? t.schema + '.' : '') + t.name)}">${esc(t.name)}</span>
  </td>
  <td class="col-tbl-type">${typeBadge}</td>
  <td class="col-tbl-format muted">${esc(t.format)}</td>
  <td class="col-tbl-size">${sizeCell}</td>
  <td class="col-tbl-maint ${maintClass}" title="${esc(t.lastMaintenanceAt ?? '')}">
    ${maintDate !== '—' ? `${esc(maintDate)} <span class="muted text-xs">(${esc(maintStatus)})</span>` : '—'}
  </td>
  <td class="col-tbl-actions">
    <button class="action-btn" data-action="maintenance" title="Configure & run table maintenance">🔧</button>
  </td>
</tr>`;
}

function attachTableListeners() {
  dom.tablesTbody.querySelectorAll('tr').forEach(row => {
    row.addEventListener('click', (/** @type {MouseEvent} */ e) => {
      const target = /** @type {HTMLElement} */ (e.target);
      const btn = /** @type {HTMLElement|null} */ (target.closest('[data-action]'));
      if (!btn) return;
      const tr = /** @type {HTMLElement} */ (btn.closest('tr'));
      const lhid = tr.dataset.lhid ?? '';
      const wsid = tr.dataset.wsid ?? '';
      const tname = tr.dataset.tname ?? '';
      const schema = tr.dataset.schema ?? '';

      if (btn.dataset.action === 'maintenance') {
        openMaintenanceModal(lhid, wsid, tname, schema);
      } else if (btn.dataset.action === 'calc-size') {
        computingSizes.add(schema ? `${schema}.${tname}` : tname);
        post({
          type: 'computeTableSize',
          lakehouseId: lhid, workspaceId: wsid, tableName: tname,
          schemaName: schema || undefined,
        });
        renderTablesPanel();
      }
    });
  });
}

// ── Manual maintenance modal (schema-enabled lakehouses) ──────────────────────
function openManualMaintenanceModal(/** @type {string} */ lhid, /** @type {string} */ wsid, /** @type {string} */ defaultSchema) {
  const existing = document.getElementById('maint-overlay');
  if (existing) existing.remove();

  const lh = state.lakehouses.find(l => l.id === lhid);
  const lhName = lh ? lh.displayName : 'Lakehouse';

  const overlay = document.createElement('div');
  overlay.id = 'maint-overlay';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal" style="width:380px">
      <h3>🔧 Maintenance — ${esc(lhName)} <span class="item-type-badge item-type-model">Schema</span></h3>

      <label>Schema name</label>
      <input type="text" id="maint-schema" value="${esc(defaultSchema)}" placeholder="dbo" />

      <label>Table name</label>
      <input type="text" id="maint-tablename" value="" placeholder="my_table" autofocus />

      <div class="maint-option">
        <label class="maint-check-label">
          <input type="checkbox" id="maint-vorder" checked />
          <strong>V-Order</strong>
        </label>
        <span class="muted text-xs">Optimize read performance (bin compaction)</span>
      </div>

      <div class="maint-option">
        <label class="maint-check-label">
          <input type="checkbox" id="maint-vacuum" />
          <strong>Vacuum</strong>
        </label>
        <span class="muted text-xs">Remove unreferenced old files</span>
      </div>

      <div id="maint-vacuum-opts" class="hidden" style="margin-left:22px;margin-bottom:8px">
        <label>Retention <span class="muted text-xs">(days)</span></label>
        <input type="number" id="maint-retention-days" value="7" min="1" max="365" style="width:80px" />
      </div>

      <div class="modal-actions">
        <button class="btn btn-secondary" id="maint-cancel">Cancel</button>
        <button class="btn btn-primary" id="maint-run">Run Maintenance</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const vacuumCb = /** @type {HTMLInputElement} */ (document.getElementById('maint-vacuum'));
  const vacuumOpts = document.getElementById('maint-vacuum-opts');
  vacuumCb.addEventListener('change', () => {
    vacuumOpts.classList.toggle('hidden', !vacuumCb.checked);
  });

  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  document.getElementById('maint-cancel').addEventListener('click', () => overlay.remove());

  document.getElementById('maint-run').addEventListener('click', () => {
    const tableNameEl = /** @type {HTMLInputElement} */ (document.getElementById('maint-tablename'));
    const tableName = tableNameEl.value.trim();
    if (!tableName) {
      tableNameEl.style.borderColor = 'var(--vscode-inputValidation-errorBorder, #f44)';
      tableNameEl.focus();
      return;
    }

    const vOrder = /** @type {HTMLInputElement} */ (document.getElementById('maint-vorder')).checked;
    const vacuum = vacuumCb.checked;
    const daysEl = /** @type {HTMLInputElement|null} */ (document.getElementById('maint-retention-days'));
    const days = daysEl ? Math.max(1, Math.min(365, parseInt(daysEl.value, 10) || 7)) : 7;
    const vacuumRetention = vacuum ? `${days}:00:00:00` : undefined;
    const schemaName = /** @type {HTMLInputElement} */ (document.getElementById('maint-schema')).value.trim() || undefined;

    post({
      type: 'runMaintenance',
      lakehouseId: lhid,
      workspaceId: wsid,
      tableName,
      schemaName,
      vOrder,
      vacuum,
      vacuumRetention,
    });
    overlay.remove();
  });
}

// ── Maintenance config modal ──────────────────────────────────────────────────
function openMaintenanceModal(/** @type {string} */ lhid, /** @type {string} */ wsid, /** @type {string} */ tableName, /** @type {string} */ tableSchema = '') {
  // Check if lakehouse is schema-enabled
  const lh = state.lakehouses.find(l => l.id === lhid);
  const isSchema = !!tableSchema || (lh?.isSchemaEnabled ?? false);
  const defaultSchema = tableSchema || lh?.defaultSchema || 'dbo';

  // Remove any existing modal
  const existing = document.getElementById('maint-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'maint-overlay';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal" style="width:380px">
      <h3>🔧 Table Maintenance — ${esc(tableName)}</h3>

      ${isSchema ? `
      <label>Schema name</label>
      <input type="text" id="maint-schema" value="${esc(defaultSchema)}" placeholder="dbo" />
      ` : ''}

      <div class="maint-option">
        <label class="maint-check-label">
          <input type="checkbox" id="maint-vorder" checked />
          <strong>V-Order</strong>
        </label>
        <span class="muted text-xs">Optimize read performance (bin compaction)</span>
      </div>

      <div class="maint-option">
        <label class="maint-check-label">
          <input type="checkbox" id="maint-vacuum" />
          <strong>Vacuum</strong>
        </label>
        <span class="muted text-xs">Remove unreferenced old files</span>
      </div>

      <div id="maint-vacuum-opts" class="hidden" style="margin-left:22px;margin-bottom:8px">
        <label>Retention <span class="muted text-xs">(days)</span></label>
        <input type="number" id="maint-retention-days" value="7" min="1" max="365" style="width:80px" />
      </div>

      <div class="modal-actions">
        <button class="btn btn-secondary" id="maint-cancel">Cancel</button>
        <button class="btn btn-primary" id="maint-run">Run Maintenance</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  // Toggle vacuum options
  const vacuumCb = /** @type {HTMLInputElement} */ (document.getElementById('maint-vacuum'));
  const vacuumOpts = document.getElementById('maint-vacuum-opts');
  vacuumCb.addEventListener('change', () => {
    vacuumOpts.classList.toggle('hidden', !vacuumCb.checked);
  });

  // Close on overlay click
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });

  document.getElementById('maint-cancel').addEventListener('click', () => overlay.remove());

  document.getElementById('maint-run').addEventListener('click', () => {
    const vOrder = /** @type {HTMLInputElement} */ (document.getElementById('maint-vorder')).checked;
    const vacuum = vacuumCb.checked;
    const daysEl = /** @type {HTMLInputElement|null} */ (document.getElementById('maint-retention-days'));
    const days = daysEl ? Math.max(1, Math.min(365, parseInt(daysEl.value, 10) || 7)) : 7;
    const vacuumRetention = vacuum ? `${days}:00:00:00` : undefined;
    const schemaEl = /** @type {HTMLInputElement|null} */ (document.getElementById('maint-schema'));
    const schemaName = schemaEl ? schemaEl.value.trim() : undefined;

    post({
      type: 'runMaintenance',
      lakehouseId: lhid,
      workspaceId: wsid,
      tableName,
      schemaName: schemaName || undefined,
      vOrder,
      vacuum,
      vacuumRetention: vacuumRetention || undefined,
    });
    overlay.remove();
  });
}

// ── Sort ──────────────────────────────────────────────────────────────────────
function updateSortArrows() {
  document.querySelectorAll('th.sortable').forEach(th => {
    const arrow = /** @type {HTMLElement|null} */ (th.querySelector('.sort-arrow'));
    if (!arrow) return;
    const col = /** @type {HTMLElement} */ (th).dataset.col;
    arrow.textContent = col === sort.col ? (sort.dir === 1 ? '▾' : '▴') : '';
  });
}

document.querySelectorAll('#lakehouse-table .sortable').forEach(th => {
  th.addEventListener('click', () => {
    const col = /** @type {HTMLElement} */ (th).dataset.col ?? '';
    if (sort.col === col) { sort.dir *= -1; } else { sort.col = col; sort.dir = 1; }
    renderLakehouseTable();
  });
});

// ── Workspace picker ──────────────────────────────────────────────────────────
let wsPickerOpen = false;

function openWsPicker() {
  wsPickerOpen = true;
  dom.wsPickerDropdown.classList.remove('hidden');
  dom.wsPickerSearch.value = '';
  dom.wsPickerSearch.focus();
  renderWsPickerList('');
}

function closeWsPicker() {
  wsPickerOpen = false;
  dom.wsPickerDropdown.classList.add('hidden');
}

function renderWsPickerList(/** @type {string} */ filter) {
  const lc = filter.toLowerCase();
  const sorted = state.workspaces.slice().sort((a, b) => {
    if (a.isFavorite && !b.isFavorite) return -1;
    if (!a.isFavorite && b.isFavorite) return 1;
    return a.displayName.localeCompare(b.displayName);
  });
  const filtered = lc ? sorted.filter(ws => ws.displayName.toLowerCase().includes(lc)) : sorted;

  dom.wsPickerList.innerHTML = '';

  // "All workspaces" row
  const allLi = document.createElement('li');
  const allActive = !state.selectedWorkspaceId;
  allLi.className = 'ws-picker-item' + (allActive ? ' active' : '');
  allLi.innerHTML = `<span class="ws-picker-dot">${allActive ? '●' : ''}</span><span class="ws-picker-name">All workspaces</span>`;
  allLi.addEventListener('click', () => { closeWsPicker(); post({ type: 'selectWorkspace', workspaceId: '' }); });
  dom.wsPickerList.appendChild(allLi);

  filtered.forEach(ws => {
    const li = document.createElement('li');
    const active = ws.id === state.selectedWorkspaceId;
    li.className = 'ws-picker-item' + (active ? ' active' : '');
    li.innerHTML = `
      <span class="ws-picker-dot">${active ? '●' : ''}</span>
      <span class="ws-picker-name">${esc(ws.displayName)}</span>`;
    li.addEventListener('click', () => { closeWsPicker(); post({ type: 'selectWorkspace', workspaceId: ws.id }); });
    dom.wsPickerList.appendChild(li);
  });
}

dom.wsPickerToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  wsPickerOpen ? closeWsPicker() : openWsPicker();
});

dom.wsPickerSearch.addEventListener('input', () => {
  renderWsPickerList(dom.wsPickerSearch.value.trim());
});

document.addEventListener('click', (e) => {
  if (wsPickerOpen && !dom.wsPicker.contains(/** @type {Node} */ (e.target))) closeWsPicker();
});

// ── Toolbar events ────────────────────────────────────────────────────────────
dom.tenantSelect.addEventListener('change', () => {
  post({ type: 'selectTenant', tenantId: dom.tenantSelect.value });
});

let filterDebounce = 0;
dom.filterInput.addEventListener('input', () => {
  localFilter.text = dom.filterInput.value;
  dom.clearFilter.style.display = localFilter.text ? 'block' : 'none';
  clearTimeout(filterDebounce);
  filterDebounce = setTimeout(renderLakehouseTable, 120);
});

dom.clearFilter.addEventListener('click', () => {
  localFilter.text = '';
  dom.filterInput.value = '';
  dom.clearFilter.style.display = 'none';
  renderLakehouseTable();
});

dom.favoritesOnly.addEventListener('change', () => {
  localFilter.favoritesOnly = dom.favoritesOnly.checked;
  renderLakehouseTable();
});

dom.btnRefresh.addEventListener('click', () => post({ type: 'refresh' }));

dom.btnCloseTables.addEventListener('click', () => post({ type: 'collapseLakehouse' }));

// ── Tables filter events ──────────────────────────────────────────────────────
let tablesFilterDebounce = 0;
dom.tablesFilter.addEventListener('input', () => {
  tableFilter.text = dom.tablesFilter.value;
  dom.clearTablesFilter.style.display = tableFilter.text ? 'block' : 'none';
  clearTimeout(tablesFilterDebounce);
  tablesFilterDebounce = setTimeout(renderTablesPanel, 100);
});

dom.clearTablesFilter.addEventListener('click', () => {
  tableFilter.text = '';
  dom.tablesFilter.value = '';
  dom.clearTablesFilter.style.display = 'none';
  renderTablesPanel();
});

// ── Lineage modal ─────────────────────────────────────────────────────────────
const LINEAGE_NODE = { w: 200, h: 46, gapX: 110, gapY: 16, pad: 20 };
const LINEAGE_COLORS = {
  lakehouse: '#4d9ce6', mirror: '#3fb6a8', item: '#b180d7', external: '#d19a66', source: '#98c379',
};
const LINEAGE_KIND_LABEL = {
  lakehouse: 'Lakehouse', mirror: 'Mirrored database', item: 'Item', external: 'External storage', source: 'Mirror source',
};

function openLineageModal(/** @type {string} */ lhid, /** @type {string} */ wsid) {
  const existing = document.getElementById('lineage-overlay');
  if (existing) existing.remove();

  const lh = state.lakehouses.find(l => l.id === lhid);
  lineage.lhId = lhid;
  lineage.scanned = 0;
  lineage.graph = null;
  lineage.selectedEdge = -1;
  lineage.centered = false;

  const overlay = document.createElement('div');
  overlay.id = 'lineage-overlay';
  overlay.className = 'modal-overlay';
  overlay.innerHTML =
    '<div class="modal" id="lineage-modal" style="width:1000px;max-width:96vw;height:90vh;padding:0;display:flex;flex-direction:column;overflow:hidden">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px 10px;border-bottom:1px solid #3c3c3c;flex-shrink:0">' +
        '<h3 style="margin:0;font-size:14px">🕸️ Lineage — ' + esc(lh ? lh.displayName : lhid) + '</h3>' +
        '<button class="btn-icon" id="lineage-close" style="position:static">✕</button>' +
      '</div>' +
      '<div id="lineage-legend" style="padding:8px 18px;font-size:11px;opacity:0.85;flex-shrink:0;border-bottom:1px solid #3c3c3c"></div>' +
      '<div id="lineage-body" style="overflow:auto;flex:1;padding:0 0 8px"></div>' +
    '</div>';
  document.body.appendChild(overlay);

  const close = () => { overlay.remove(); lineage.lhId = ''; post({ type: 'cancelLineage' }); };
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  document.getElementById('lineage-close').addEventListener('click', close);
  document.getElementById('lineage-body').addEventListener('click', e => {
    const edgeEl = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-edge]'));
    lineage.selectedEdge = edgeEl ? Number(edgeEl.dataset.edge) : -1;
    renderLineageModal();
  });

  renderLineageModal();
  post({ type: 'loadLineage', lakehouseId: lhid, workspaceId: wsid });
}

/** Columns by longest path from a source, so data flows left to right.
 *
 *  Lakehouses can feed each other both ways (A has shortcuts into B and B into A),
 *  and a layering cannot place a cycle left to right. A depth-first walk from the
 *  sources finds the edge that closes each cycle; those "back" edges are left out
 *  of the layering and drawn as arcs under the nodes instead. */
function layoutLineage(/** @type {any} */ graph) {
  const out = new Map(graph.nodes.map((/** @type {any} */ n) => [n.id, []]));
  const hasIncoming = new Set();
  graph.edges.forEach((/** @type {any} */ e, /** @type {number} */ i) => {
    out.get(e.from).push(i);
    hasIncoming.add(e.to);
  });

  // Start from sources so the edge flagged as "back" is the one closing the cycle
  // against the flow (an upstream-most node first), not an arbitrary one.
  const order = [
    ...graph.nodes.filter((/** @type {any} */ n) => !hasIncoming.has(n.id)),
    ...graph.nodes.filter((/** @type {any} */ n) => hasIncoming.has(n.id)),
  ];
  const back = new Set();
  const state = new Map(); // 1 = on the current path, 2 = done
  const visit = (/** @type {string} */ id) => {
    state.set(id, 1);
    for (const i of out.get(id)) {
      const to = graph.edges[i].to;
      if (state.get(to) === 1) back.add(i);
      else if (!state.has(to)) visit(to);
    }
    state.set(id, 2);
  };
  for (const n of order) if (!state.has(n.id)) visit(n.id);

  // Longest path over what is now a DAG (Kahn's order); null if a cycle remains.
  const layer = (/** @type {Set<number>} */ skipped) => {
    const level = new Map(graph.nodes.map((/** @type {any} */ n) => [n.id, 0]));
    const indeg = new Map(graph.nodes.map((/** @type {any} */ n) => [n.id, 0]));
    graph.edges.forEach((/** @type {any} */ e, /** @type {number} */ i) => { if (!skipped.has(i)) indeg.set(e.to, indeg.get(e.to) + 1); });
    const queue = graph.nodes.filter((/** @type {any} */ n) => indeg.get(n.id) === 0).map((/** @type {any} */ n) => n.id);
    let done = 0;
    while (queue.length) {
      const id = queue.shift();
      done++;
      for (const i of out.get(id)) {
        if (skipped.has(i)) continue;
        const to = graph.edges[i].to;
        level.set(to, Math.max(level.get(to), level.get(id) + 1));
        indeg.set(to, indeg.get(to) - 1);
        if (indeg.get(to) === 0) queue.push(to);
      }
    }
    return done === graph.nodes.length ? level : null;
  };

  // Two lakehouses with shortcuts into each other: arc the lighter direction, so
  // the heavy one keeps its place in the flow. Kept only if the layering still works.
  for (const i of [...back]) {
    const e = graph.edges[i];
    const j = graph.edges.findIndex((/** @type {any} */ r, /** @type {number} */ k) => r.from === e.to && r.to === e.from && !back.has(k));
    if (j < 0 || e.shortcuts.length <= graph.edges[j].shortcuts.length) continue;
    const swapped = new Set(back);
    swapped.delete(i);
    swapped.add(j);
    if (layer(swapped)) { back.delete(i); back.add(j); }
  }
  const level = layer(back) ?? new Map(graph.nodes.map((/** @type {any} */ n) => [n.id, 0]));

  // Dense columns: a sparse array here once turned the height into NaN.
  const used = [...new Set(level.values())].sort((x, y) => x - y);
  const columns = used.map(() => /** @type {any[]} */ ([]));
  for (const n of graph.nodes) columns[used.indexOf(level.get(n.id))].push(n);
  const rows = Math.max(1, ...columns.map(c => c.length));
  const colHeight = rows * (LINEAGE_NODE.h + LINEAGE_NODE.gapY) - LINEAGE_NODE.gapY;

  const pos = new Map();
  const column = new Map();
  columns.forEach((col, ci) => {
    col.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
    const offset = (colHeight - (col.length * (LINEAGE_NODE.h + LINEAGE_NODE.gapY) - LINEAGE_NODE.gapY)) / 2;
    col.forEach((n, ri) => {
      column.set(n.id, ci);
      pos.set(n.id, {
        x: LINEAGE_NODE.pad + ci * (LINEAGE_NODE.w + LINEAGE_NODE.gapX),
        y: LINEAGE_NODE.pad + offset + ri * (LINEAGE_NODE.h + LINEAGE_NODE.gapY),
      });
    });
  });
  return {
    pos,
    column,
    back,
    width: LINEAGE_NODE.pad * 2 + columns.length * (LINEAGE_NODE.w + LINEAGE_NODE.gapX) - LINEAGE_NODE.gapX,
    height: LINEAGE_NODE.pad * 2 + colHeight,
  };
}

function lineageEdgeLabel(/** @type {any} */ e) {
  if (e.kind === 'mirror') return 'replicates';
  const tables = e.shortcuts.filter((/** @type {any} */ s) => s.area === 'Tables').length;
  if (tables > 0) return tables + ' table' + (tables === 1 ? '' : 's');
  return e.shortcuts.length + ' shortcut' + (e.shortcuts.length === 1 ? '' : 's');
}

function renderLineageModal() {
  const body = document.getElementById('lineage-body');
  if (!body) return;
  const graph = lineage.graph;

  if (!graph) {
    body.innerHTML = '<div style="padding:24px;text-align:center;font-size:12px;opacity:0.7">' +
      'Reading shortcuts… ' + (lineage.scanned ? lineage.scanned + ' lakehouse' + (lineage.scanned === 1 ? '' : 's') + ' scanned' : '') + '</div>';
    return;
  }
  if (graph.edges.length === 0) {
    body.innerHTML = '<div style="padding:24px;text-align:center;font-size:12px;opacity:0.7">' +
      'No shortcut or mirrored source found for this lakehouse.</div>' + lineageWarningsHtml(graph);
    return;
  }

  const { pos, column, back, width, height } = layoutLineage(graph);
  const N = LINEAGE_NODE;
  // An edge skipping a column would run straight behind the nodes in between, so
  // it is lifted into an arc above them; an edge against the flow (it closes a
  // cycle) goes under the nodes. The viewBox gets room for both.
  const ARC = 55;
  const hasUpArcs = graph.edges.some((/** @type {any} */ e, /** @type {number} */ i) => !back.has(i) && column.get(e.to) - column.get(e.from) > 1);
  const headroom = hasUpArcs ? ARC : 0;
  const footroom = back.size > 0 ? ARC : 0;

  const edgesSvg = graph.edges.map((/** @type {any} */ e, /** @type {number} */ i) => {
    const a = pos.get(e.from), b = pos.get(e.to);
    let d, mx, my;
    if (back.has(i)) {
      const x1 = a.x + N.w / 2, y1 = a.y + N.h, x2 = b.x + N.w / 2, y2 = b.y + N.h;
      mx = (x1 + x2) / 2;
      my = (y1 + y2) / 2 + ARC * 0.75;
      d = 'M' + x1 + ',' + y1 + ' C' + x1 + ',' + (y1 + ARC) + ' ' + x2 + ',' + (y2 + ARC) + ' ' + x2 + ',' + y2;
    } else {
      const x1 = a.x + N.w, y1 = a.y + N.h / 2, x2 = b.x, y2 = b.y + N.h / 2;
      const lift = column.get(e.to) - column.get(e.from) > 1 ? ARC : 0;
      mx = (x1 + x2) / 2;
      my = (y1 + y2) / 2 - lift * 0.75; // cubic midpoint, with both controls lifted
      d = 'M' + x1 + ',' + y1 + ' C' + mx + ',' + (y1 - lift) + ' ' + mx + ',' + (y2 - lift) + ' ' + x2 + ',' + y2;
    }
    const sel = i === lineage.selectedEdge;
    const label = lineageEdgeLabel(e);
    return '<g data-edge="' + i + '" style="cursor:pointer">' +
      '<path d="' + d + '" fill="none" stroke="' + (sel ? '#4d9ce6' : '#8a8a8a') + '" stroke-width="' + (sel ? 2.5 : 1.5) +
        '"' + (e.kind === 'mirror' ? ' stroke-dasharray="5 3"' : '') + ' marker-end="url(#lineage-arrow)"/>' +
      '<path d="' + d + '" fill="none" stroke="transparent" stroke-width="14"/>' +
      '<rect x="' + (mx - 36) + '" y="' + (my - 9) + '" width="72" height="18" rx="9" fill="#1e1e1e" stroke="#3c3c3c"/>' +
      '<text x="' + mx + '" y="' + (my + 4) + '" text-anchor="middle" font-size="10" fill="currentColor">' + esc(label) + '</text>' +
    '</g>';
  }).join('');

  const nodesSvg = graph.nodes.map((/** @type {any} */ n) => {
    const p = pos.get(n.id);
    const color = LINEAGE_COLORS[n.kind] ?? '#8a8a8a';
    const inaccessible = n.status === 'inaccessible';
    const sub = n.detail || n.workspaceName || LINEAGE_KIND_LABEL[n.kind];
    const isFocus = n.kind === 'lakehouse' && n.itemId === lineage.lhId;
    return '<g><title>' + esc(LINEAGE_KIND_LABEL[n.kind] + ': ' + n.label + (n.workspaceName ? ' (' + n.workspaceName + ')' : '') +
        (inaccessible ? ' — you have no access to this item' : '')) + '</title>' +
      '<rect x="' + p.x + '" y="' + p.y + '" width="' + N.w + '" height="' + N.h + '" rx="6" fill="' + color + '22" stroke="' + color +
        '" stroke-width="' + (isFocus ? 3 : 1.5) + '"' + (inaccessible ? ' stroke-dasharray="4 3"' : '') + '/>' +
      '<text x="' + (p.x + 10) + '" y="' + (p.y + 19) + '" font-size="12" font-weight="600" fill="currentColor">' + esc(truncate(n.label, 26)) + '</text>' +
      '<text x="' + (p.x + 10) + '" y="' + (p.y + 35) + '" font-size="10" fill="currentColor" opacity="0.65">' + esc(truncate(sub, 32)) + '</text>' +
    '</g>';
  }).join('');

  const legend = Object.keys(LINEAGE_COLORS).filter(k => graph.nodes.some((/** @type {any} */ n) => n.kind === k)).map(k =>
    '<span style="display:inline-flex;align-items:center;gap:4px;margin-right:14px"><span style="width:10px;height:10px;border-radius:2px;background:' +
      LINEAGE_COLORS[k] + '"></span>' + LINEAGE_KIND_LABEL[k] + '</span>').join('');

  // Re-rendering on every link click would snap the view back to the top-left.
  const keepLeft = body.scrollLeft, keepTop = body.scrollTop;
  // Kept outside the scrolling body so it stays visible on a tall graph.
  document.getElementById('lineage-legend').innerHTML = legend +
    '<span style="opacity:0.7">Data flows left → right · downstream covers the lakehouses listed in this panel · click a link for details</span>';
  body.innerHTML =
    '<div style="padding:6px 0"><svg width="' + width + '" height="' + (height + headroom + footroom) + '" viewBox="0 ' + (-headroom) + ' ' + width + ' ' + (height + headroom + footroom) + '" style="display:block;margin:0 auto">' +
      '<defs><marker id="lineage-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">' +
      '<path d="M0,0 L10,5 L0,10 z" fill="#8a8a8a"/></marker></defs>' + edgesSvg + nodesSvg + '</svg></div>' +
    lineageEdgeDetailHtml(graph) + lineageWarningsHtml(graph);

  if (lineage.centered) {
    body.scrollLeft = keepLeft;
    body.scrollTop = keepTop;
  } else {
    // First view: centre on the lakehouse that was asked about — in a big graph
    // the top-left corner is usually some unrelated external store.
    lineage.centered = true;
    const focus = graph.nodes.find((/** @type {any} */ n) => n.kind === 'lakehouse' && n.itemId === lineage.lhId);
    const p = focus && pos.get(focus.id);
    if (p) {
      body.scrollLeft = p.x + N.w / 2 - body.clientWidth / 2;
      body.scrollTop = p.y + headroom + N.h / 2 - body.clientHeight / 2 + 40;
    }
  }
}

function lineageEdgeDetailHtml(/** @type {any} */ graph) {
  const e = graph.edges[lineage.selectedEdge];
  if (!e) return '';
  const byId = (/** @type {string} */ id) => graph.nodes.find((/** @type {any} */ n) => n.id === id);
  const shown = e.shortcuts.slice(0, 200);
  const rows = shown.map((/** @type {any} */ s) =>
    '<tr><td style="padding:2px 10px 2px 0">' + esc((s.path ? s.path + '/' : '') + s.name) + '</td>' +
    '<td style="padding:2px 0;opacity:0.7">' + (s.targetPath ? '← ' + esc(s.targetPath) : '') + '</td></tr>').join('');
  return '<div style="padding:8px 18px;border-top:1px solid #3c3c3c;font-size:12px">' +
    '<div style="font-weight:600;margin-bottom:6px">' + esc(byId(e.from).label) + ' → ' + esc(byId(e.to).label) + '</div>' +
    (rows ? '<table style="border-collapse:collapse;font-size:11px">' + rows + '</table>' : '<span style="opacity:0.7">Mirrored database replication</span>') +
    (e.shortcuts.length > shown.length ? '<div style="opacity:0.7;margin-top:4px">… and ' + (e.shortcuts.length - shown.length) + ' more</div>' : '') +
  '</div>';
}

function lineageWarningsHtml(/** @type {any} */ graph) {
  if (!graph.warnings.length) return '';
  return '<div style="padding:8px 18px;border-top:1px solid #3c3c3c;font-size:11px;color:#d19a66">' +
    graph.warnings.slice(0, 10).map((/** @type {string} */ w) => '⚠ ' + esc(w)).join('<br>') +
    (graph.warnings.length > 10 ? '<br>… and ' + (graph.warnings.length - 10) + ' more' : '') + '</div>';
}

// ── Overview modal ────────────────────────────────────────────────────────────
function scheduleOverviewRender() {
  if (overviewRenderScheduled) return;
  overviewRenderScheduled = true;
  setTimeout(() => { overviewRenderScheduled = false; renderOverviewModal(); }, 120);
}

function injectOverviewStyles() {
  if (document.getElementById('overview-styles')) return;
  const style = document.createElement('style');
  style.id = 'overview-styles';
  style.textContent = `
.overview-modal {
  width: 720px; max-width: 94vw; max-height: 88vh;
  padding: 0; display: flex; flex-direction: column;
}
.overview-modal-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 14px 18px 10px; border-bottom: 1px solid var(--fp-border); flex-shrink: 0;
}
.overview-modal-header h3 { margin: 0; font-size: 14px; }
.overview-body { overflow-y: auto; flex: 1; padding: 0 0 8px; }
.overview-loading { padding: 24px; text-align: center; color: var(--vscode-descriptionForeground); font-size: 12px; }
.overview-stats {
  display: flex; gap: 12px; padding: 14px 18px 12px;
  flex-wrap: wrap; border-bottom: 1px solid var(--fp-border);
}
.stat-card {
  background: var(--fp-bg-alt, rgba(255,255,255,0.04));
  border: 1px solid var(--fp-border); border-radius: 6px;
  padding: 10px 16px; min-width: 110px; flex: 1;
}
.stat-value { font-size: 20px; font-weight: 600; color: var(--vscode-foreground); line-height: 1.2; }
.stat-label { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 2px; }
.overview-section { padding: 12px 18px; border-bottom: 1px solid var(--fp-border); }
.overview-section:last-child { border-bottom: none; }
.overview-section-header {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 12px; font-weight: 600; color: var(--vscode-foreground); margin-bottom: 8px;
}
.overview-table-wrap { max-height: 280px; overflow-y: auto; }
.overview-progress-bar { height: 4px; background: var(--fp-border); border-radius: 2px; overflow: hidden; margin-bottom: 4px; }
.overview-progress-fill { height: 100%; background: var(--fp-blue, #4d9ce6); transition: width 0.3s ease; }
.overview-health { display: flex; gap: 20px; flex-wrap: wrap; font-size: 12px; color: var(--vscode-foreground); }
.overview-schemas { display: flex; flex-wrap: wrap; gap: 6px; }
.schema-pill {
  background: var(--fp-bg-alt, rgba(255,255,255,0.05));
  border: 1px solid var(--fp-border); border-radius: 12px;
  padding: 2px 10px; font-size: 11px; color: var(--vscode-foreground);
  cursor: pointer; transition: border-color 0.15s, background 0.15s;
}
.schema-pill:hover { border-color: var(--fp-blue); }
.schema-pill-active { background: rgba(77,156,230,0.15); border-color: var(--fp-blue); color: var(--fp-blue); }
.overview-row-maint {
  opacity: 1 !important; font-size: 14px !important;
  color: var(--vscode-foreground) !important; cursor: pointer;
}
`;
  document.head.appendChild(style);
}

function openOverviewModal(/** @type {string} */ lhid, /** @type {string} */ wsid) {
  injectOverviewStyles();
  const existing = document.getElementById('overview-overlay');
  if (existing) existing.remove();

  const lh = state.lakehouses.find(l => l.id === lhid);
  const lhName = lh ? lh.displayName : lhid;

  const overlay = document.createElement('div');
  overlay.id = 'overview-overlay';
  overlay.className = 'modal-overlay';
  overlay.dataset.lhid = lhid;
  overlay.dataset.wsid = wsid;
  overlay.innerHTML =
    '<div class="modal overview-modal">' +
      '<div class="overview-modal-header">' +
        '<h3>📊 Overview — ' + esc(lhName) + '</h3>' +
        '<button class="btn-icon" id="overview-close">✕</button>' +
      '</div>' +
      '<div id="overview-body" class="overview-body">' +
        '<div class="overview-loading">Loading tables…</div>' +
      '</div>' +
    '</div>';

  document.body.appendChild(overlay);

  // Style the modal container inline (bypass VS Code webview CSS restrictions)
  const modalEl = /** @type {HTMLElement} */ (overlay.querySelector('.overview-modal'));
  if (modalEl) {
    modalEl.style.cssText = 'width:720px;max-width:94vw;max-height:88vh;padding:0;display:flex;flex-direction:column;overflow:hidden';
  }
  const headerEl = /** @type {HTMLElement} */ (overlay.querySelector('.overview-modal-header'));
  if (headerEl) {
    headerEl.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:14px 18px 10px;border-bottom:1px solid #3c3c3c;flex-shrink:0';
  }
  const bodyEl = /** @type {HTMLElement} */ (overlay.querySelector('.overview-body'));
  if (bodyEl) {
    bodyEl.style.cssText = 'overflow-y:auto;flex:1;padding:0 0 8px';
  }

  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.getElementById('overview-close').addEventListener('click', () => overlay.remove());

  post({ type: 'openOverview', lakehouseId: lhid, workspaceId: wsid });
}

/**
 * Applies all overview-specific styles directly to DOM elements.
 * This bypasses stylesheet loading/caching issues in VS Code webviews.
 * @param {HTMLElement} body - The #overview-body element
 */
function _styleOverviewDOM(body) {
  if (!body) return;
  const S = {
    stats:       'display:flex;gap:12px;padding:14px 18px 12px;flex-wrap:wrap;border-bottom:1px solid #3c3c3c',
    card:        'background:rgba(255,255,255,0.05);border:1px solid #3c3c3c;border-radius:6px;padding:10px 16px;min-width:110px;flex:1',
    statValue:   'font-size:20px;font-weight:600;line-height:1.2',
    statLabel:   'font-size:11px;opacity:0.65;margin-top:2px',
    section:     'padding:12px 18px;border-bottom:1px solid #3c3c3c',
    secHeader:   'display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:600;margin-bottom:8px',
    tblWrap:     'max-height:280px;overflow-y:auto',
    health:      'display:flex;gap:20px;flex-wrap:wrap;font-size:12px',
    schemas:     'display:flex;flex-wrap:wrap;gap:6px;margin-top:4px',
    pill:        'background:rgba(255,255,255,0.06);border:1px solid #3c3c3c;border-radius:12px;padding:2px 10px;font-size:11px;cursor:pointer;display:inline-block',
    pillActive:  'background:rgba(77,156,230,0.15);border:1px solid #4d9ce6;border-radius:12px;padding:2px 10px;font-size:11px;cursor:pointer;color:#4d9ce6;display:inline-block',
    maintBtn:    'background:none;border:none;font-size:15px;cursor:pointer;padding:2px 5px;opacity:1;line-height:1',
    badgeManaged:'display:inline-block;padding:1px 6px;border-radius:3px;font-size:10px;font-weight:600;background:rgba(77,156,230,0.15);color:#4d9ce6',
    badgeExt:    'display:inline-block;padding:1px 6px;border-radius:3px;font-size:10px;font-weight:600;background:rgba(177,128,215,0.15);color:#b180d7',
    progressBar: 'height:4px;background:#3c3c3c;border-radius:2px;overflow:hidden;margin-bottom:4px',
    progressFill:'height:100%;background:#4d9ce6;transition:width 0.3s ease',
  };

  const q  = (sel) => body.querySelector(sel);
  const qa = (sel) => body.querySelectorAll(sel);

  const stats = q('.overview-stats');
  if (stats) stats.style.cssText = S.stats;

  qa('.stat-card').forEach(el => { el.style.cssText = S.card; });
  qa('.stat-value').forEach(el => { el.style.cssText = S.statValue; });
  qa('.stat-label').forEach(el => { el.style.cssText = S.statLabel; });

  qa('.overview-section').forEach(el => { el.style.cssText = S.section; });
  qa('.overview-section-header').forEach(el => { el.style.cssText = S.secHeader; });

  const tblWrap = q('.overview-table-wrap');
  if (tblWrap) tblWrap.style.cssText = S.tblWrap;

  const health = q('.overview-health');
  if (health) health.style.cssText = S.health;

  const schemas = q('.overview-schemas');
  if (schemas) schemas.style.cssText = S.schemas;

  qa('.schema-pill').forEach(el => {
    el.style.cssText = el.classList.contains('schema-pill-active') ? S.pillActive : S.pill;
  });

  qa('.overview-row-maint').forEach(el => { el.style.cssText = S.maintBtn; });

  qa('.item-type-badge').forEach(el => {
    el.style.cssText = el.classList.contains('item-type-model') ? S.badgeExt : S.badgeManaged;
  });

  const bar = q('.overview-progress-bar');
  if (bar) {
    bar.style.cssText = S.progressBar;
    const fill = bar.querySelector('.overview-progress-fill');
    if (fill) fill.style.cssText = S.progressFill + ';width:' + (fill.style.width || '0%');
  }
}

function renderOverviewModal() {
  const overlay = /** @type {HTMLElement|null} */ (document.getElementById('overview-overlay'));
  if (!overlay) return;
  const body = document.getElementById('overview-body');
  if (!body) return;

  const lhid = overlay.dataset.lhid ?? '';
  const wsid  = overlay.dataset.wsid  ?? '';
  const lh = state.lakehouses.find(l => l.id === lhid);

  // body.innerHTML is rebuilt on every render — on each keystroke in the filter
  // box, and every few seconds while a maintenance or size batch reports
  // progress. That dropped focus after one typed character and snapped the
  // table list back to the top. Capture both, restore them after the rebuild.
  const focusedEl   = /** @type {any} */ (document.activeElement);
  const focusedId   = focusedEl && body.contains(focusedEl) ? focusedEl.id : '';
  const selStart    = focusedId && typeof focusedEl.selectionStart === 'number' ? focusedEl.selectionStart : null;
  const selEnd      = focusedId && typeof focusedEl.selectionEnd === 'number' ? focusedEl.selectionEnd : null;
  const bodyScroll  = body.scrollTop;
  const tableScroll = /** @type {HTMLElement|null} */ (body.querySelector('.overview-table-wrap'))?.scrollTop ?? 0;

  // ── Schema list ─────────────────────────────────────────────────────────────
  const allSchemas = /** @type {string[]} */ (
    [...new Set(overviewTables.map(t => t.schema).filter(s => s != null && s !== ''))].sort()
  );
  const hasSchemas = allSchemas.length > 1;

  // Tables scoped to selected schema
  const schemaFiltered = overviewSchemaFilter
    ? overviewTables.filter(t => t.schema === overviewSchemaFilter)
    : overviewTables;

  const allMeasured     = overviewTables.filter(t => t.sizeBytes != null && t.sizeBytes >= 0);
  const measuredPct     = overviewTables.length > 0 ? Math.round(allMeasured.length / overviewTables.length * 100) : 0;
  const totalKnownBytes = allMeasured.reduce((s, t) => s + (t.sizeBytes ?? 0), 0);
  const managedCount    = overviewTables.filter(t => (t.type ?? 'Managed') === 'Managed').length;
  const externalCount   = overviewTables.filter(t => t.type === 'External').length;

  const unmeasuredInScope  = schemaFiltered.filter(t => t.sizeBytes == null);
  const measuredInScope    = schemaFiltered.filter(t => t.sizeBytes != null && t.sizeBytes >= 0);
  const sortedBySize       = measuredInScope.slice().sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));

  // Maintenance health, over the tables in scope (so the counts match the list)
  /** @type {Record<string, number>} */
  const bucketCounts = { failed: 0, inprogress: 0, completed: 0, never: 0 };
  for (const t of schemaFiltered) bucketCounts[maintBucket(t)]++;

  // Rows: the largest measured tables — or, with a status filter, every table in
  // that status. A failed table isn't necessarily measured, so the filtered list
  // also includes unmeasured tables (after the measured ones, by name).
  const nameFilterLower = overviewTableFilter.toLowerCase();
  const nameMatches = (/** @type {any} */ t) =>
    !overviewTableFilter || tableKey(t).toLowerCase().includes(nameFilterLower);
  let candidates = sortedBySize;
  if (overviewMaintFilter) {
    const inBucket = schemaFiltered.filter(t => maintBucket(t) === overviewMaintFilter);
    candidates = [
      ...inBucket.filter(isMeasured).sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0)),
      ...inBucket.filter(t => !isMeasured(t)).sort((a, b) => tableKey(a).localeCompare(tableKey(b))),
    ];
  }
  const listRows    = candidates.filter(nameMatches);
  const visibleRows = listRows.slice(0, overviewVisibleCount);
  const hiddenCount = listRows.length - visibleRows.length;

  // Schema breakdown
  /** @type {Map<string, number>} */
  const schemaMap = new Map();
  if (lh?.isSchemaEnabled) {
    for (const t of overviewTables) {
      const s = t.schema ?? 'unknown';
      schemaMap.set(s, (schemaMap.get(s) ?? 0) + 1);
    }
  }
  const schemaEntries = [...schemaMap.entries()].sort((a, b) => b[1] - a[1]);

  // ── Controls ─────────────────────────────────────────────────────────────────
  const schemaDropdown = hasSchemas
    ? '<select id="overview-schema-select" class="select" style="height:26px;font-size:12px">' +
        '<option value="">All schemas</option>' +
        allSchemas.map(s =>
          '<option value="' + esc(s) + '"' + (overviewSchemaFilter === s ? ' selected' : '') + '>' + esc(s) + '</option>'
        ).join('') +
      '</select>'
    : '';

  const scopeLabel = overviewSchemaFilter
    ? esc(overviewSchemaFilter) + ' (' + unmeasuredInScope.length + ' unmeasured)'
    : 'all (' + unmeasuredInScope.length + ' unmeasured)';

  const analyzeBtn = !overviewComputing && unmeasuredInScope.length > 0
    ? '<button class="btn btn-primary" id="overview-analyze" style="font-size:11px">📐 Analyze ' + scopeLabel + '</button>'
    : '';
  // Analyze only covers tables never measured, and disappears once they all are —
  // so after an Optimize / Vacuum there was no way to re-measure the ranking.
  // This recomputes every table in scope. Hidden while a single-row refresh is in
  // flight: its 1/1 completion would end the batch's progress state early.
  const refreshAllBtn = !overviewComputing && measuredInScope.length > 0 && overviewRefreshingKeys.size === 0
    ? '<button class="btn btn-secondary" id="overview-refresh-all" style="font-size:11px"' +
        ' title="Recompute the size of every table in this scope — use after Optimize / Vacuum.' +
        ' Largest tables are refreshed first; current sizes stay visible until replaced.">' +
        '↻ Refresh all ' + schemaFiltered.length + '</button>'
    : '';
  const cancelBtn = overviewComputing
    ? '<button class="btn btn-secondary" id="overview-cancel" style="font-size:11px">■ Cancel</button>'
    : '';

  const progressBar = overviewComputing
    ? '<div class="overview-progress-bar" style="margin-top:8px"><div class="overview-progress-fill" style="width:' +
        (overviewBatchTotal > 0 ? Math.round(overviewBatchDone / overviewBatchTotal * 100) : 0) +
        '%"></div></div>' +
      '<div class="muted text-xs" style="margin:4px 0 2px">Computing… ' + overviewBatchDone + ' / ' + overviewBatchTotal +
        (overviewBatchDone > 0 ? ' — ranking updates live' : '') + '</div>'
    : (unmeasuredInScope.length > 0 && allMeasured.length === 0
        ? '<div class="muted text-xs" style="margin-top:6px">Click "Analyze" to compute all sizes and get the true ranking.</div>'
        : '');

  // ── Top-N rows ────────────────────────────────────────────────────────────────
  const bulkActive  = !!overviewBulk && !overviewBulk.finished;
  const maintAllBtn = visibleRows.length > 0 && !bulkActive
    ? '<button class="btn btn-secondary" id="overview-maint-all" style="font-size:11px"' +
        ' title="Run maintenance on the ' + visibleRows.length + ' tables listed below">🔧 Maintain ' + visibleRows.length + ' shown</button>'
    : '';

  const statusSelect =
    '<select id="overview-maint-filter" class="select" style="height:24px;font-size:11px" title="Filter by maintenance status">' +
      '<option value="">Largest tables</option>' +
      MAINT_BUCKETS.map(([k, label]) =>
        '<option value="' + k + '"' + (overviewMaintFilter === k ? ' selected' : '') + '>' +
          label + ' (' + bucketCounts[k] + ')</option>'
      ).join('') +
    '</select>';

  const bulkBlock = overviewBulk ? bulkProgressHtml(overviewBulk) : '';

  const tableRowsHtml = visibleRows.length === 0
    ? '<tr><td colspan="6" class="muted" style="padding:14px;text-align:center">' +
        (overviewMaintFilter
          ? 'No tables with status "' + esc(bucketLabel(overviewMaintFilter)) + '"' +
              (overviewTableFilter ? ' matching "' + esc(overviewTableFilter) + '"' : '') + '.'
          : overviewTableFilter && sortedBySize.length > 0
          ? 'No measured tables match "' + esc(overviewTableFilter) + '".'
          : overviewComputing ? 'Computing — first results will appear shortly…' : 'No sizes computed yet — click Analyze to start.') +
      '</td></tr>'
    : visibleRows.map((t, i) => {
        const typeVal   = t.type ?? 'Managed';
        const typeBadge = typeVal === 'External'
          ? '<span class="item-type-badge item-type-model">External</span>'
          : '<span class="item-type-badge item-type-pipeline">Managed</span>';
        const nameHtml  = t.schema
          ? '<span class="muted text-xs">' + esc(t.schema) + '.</span>' + esc(t.name)
          : esc(t.name);
        const bucket = maintBucket(t);
        const maintClass = bucket === 'failed'    ? 'status-failed'
                         : bucket === 'completed' ? 'status-succeeded'
                         : bucket === 'inprogress'? 'status-inprogress' : '';
        // Failure reasons are only known for jobs followed in this session.
        const maintTitle = t.maintenanceError
          ? (t.maintenanceStatus ?? '') + '\n' + t.maintenanceError
          : (t.maintenanceStatus ?? 'Never maintained');
        const maintLabel = t.lastMaintenanceAt ? formatRelative(t.lastMaintenanceAt) : '—';
        const shortStatus = t.maintenanceStatus
          ? ' <span class="muted text-xs">(' + esc(t.maintenanceStatus.split(' — ')[0]) + ')</span>'
          : '';
        const tkey = t.schema ? t.schema + '.' + t.name : t.name;
        const isRefreshing = overviewRefreshingKeys.has(tkey);
        // No per-row ↻ while a batch runs: its own 1/1 progress message would
        // mark the whole batch finished.
        const refreshBtn = isRefreshing
          ? '<span class="muted text-xs" style="margin-left:4px">⏳</span>'
          : overviewComputing
            ? ''
            : '<button class="action-btn overview-row-refresh" data-tname="' + esc(t.name) + '" data-tschema="' + esc(t.schema ?? '') + '"' +
              ' title="Refresh size" style="opacity:1;font-size:12px;padding:0 2px;margin-left:3px">↻</button>';
        return '<tr data-tname="' + esc(t.name) + '" data-tschema="' + esc(t.schema ?? '') + '">' +
          '<td class="muted text-xs" style="width:28px;text-align:right">' + (i + 1) + '</td>' +
          '<td style="max-width:200px"><span class="pipeline-name" title="' + esc((t.schema ? t.schema + '.' : '') + t.name) + '">' + nameHtml + '</span></td>' +
          '<td style="width:90px">' + typeBadge + '</td>' +
          '<td style="width:96px;white-space:nowrap"><span style="font-weight:600">' +
            (isMeasured(t) ? esc(formatBytes(t.sizeBytes)) : '<span class="muted">—</span>') + '</span>' + refreshBtn + '</td>' +
          '<td class="' + maintClass + '" style="width:120px;font-size:11px" title="' + esc(maintTitle) + '">' +
            esc(maintLabel) + shortStatus + (t.maintenanceError ? ' ⓘ' : '') + '</td>' +
          '<td style="width:36px"><button class="action-btn overview-row-maint" title="Run maintenance on this table">🔧</button></td>' +
        '</tr>';
      }).join('');

  // "Show all" only when more than one extra page is hidden — otherwise
  // "Show N more" already shows everything.
  const showMoreBtn = hiddenCount > 0
    ? '<div style="display:flex;gap:6px;margin:6px 0">' +
        '<button class="btn btn-secondary" id="overview-show-more" style="font-size:11px">Show ' + Math.min(15, hiddenCount) + ' more ↓</button>' +
        (hiddenCount > 15
          ? '<button class="btn btn-secondary" id="overview-show-all" style="font-size:11px">Show all ' + listRows.length + '</button>'
          : '') +
      '</div>'
    : !overviewMaintFilter && unmeasuredInScope.length > 0 && !overviewComputing
      ? '<div class="muted text-xs" style="padding:6px 0">' + unmeasuredInScope.length + ' tables not yet measured — "Analyze" for the complete ranking.</div>'
      : '';

  // ── Schema breakdown pills ────────────────────────────────────────────────────
  const schemaSection = schemaEntries.length > 0
    ? '<div class="overview-section">' +
        '<div class="overview-section-header">Schema breakdown</div>' +
        '<div class="overview-schemas">' +
          schemaEntries.map(([s, n]) =>
            '<span class="schema-pill' + (overviewSchemaFilter === s ? ' schema-pill-active' : '') +
            '" data-schema="' + esc(s) + '" title="Click to filter"><strong>' + esc(s) + '</strong> ' + n + '</span>'
          ).join('') +
        '</div>' +
      '</div>'
    : '';

  // ── Assemble ─────────────────────────────────────────────────────────────────
  body.innerHTML =
    '<div class="overview-stats">' +
      '<div class="stat-card"><div class="stat-value">' + overviewTables.length + '</div><div class="stat-label">Tables</div></div>' +
      '<div class="stat-card"><div class="stat-value">' + allMeasured.length +
        ' <span class="muted text-xs">(' + measuredPct + '%)</span></div><div class="stat-label">Measured</div></div>' +
      '<div class="stat-card"><div class="stat-value">' + esc(formatBytes(totalKnownBytes)) + '</div><div class="stat-label">Known size</div></div>' +
      (managedCount || externalCount
        ? '<div class="stat-card"><div class="stat-value">' + managedCount + ' / ' + externalCount + '</div><div class="stat-label">Managed / Ext.</div></div>'
        : '') +
    '</div>' +

    '<div class="overview-section">' +
      '<div class="overview-section-header"><span>Storage analysis</span>' +
        '<div style="display:flex;align-items:center;gap:6px">' + schemaDropdown + analyzeBtn + refreshAllBtn + cancelBtn + '</div>' +
      '</div>' +
      progressBar +
    '</div>' +

    '<div class="overview-section" id="overview-tables-section">' +
      '<div class="overview-section-header">' +
        '<span>' + (overviewMaintFilter ? MAINT_TITLES[overviewMaintFilter] + ' (' + listRows.length + ')' : 'Largest tables') +
          (overviewSchemaFilter ? ' — ' + esc(overviewSchemaFilter) : '') + '</span>' +
        '<div style="display:flex;align-items:center;gap:8px">' +
          statusSelect +
          '<input type="text" id="overview-table-filter" class="input" placeholder="Filter tables…"' +
            ' value="' + esc(overviewTableFilter) + '" autocomplete="off"' +
            // margin/padding reset: the overview is a .modal, and ".modal input" (meant
            // for dialog forms) adds a 10px bottom margin that pushed this box 5px above
            // the select and the button next to it.
            ' style="height:24px;font-size:11px;width:140px;flex-shrink:0;margin:0;padding:2px 6px" />' +
          maintAllBtn +
        '</div>' +
      '</div>' +
      bulkBlock +
      '<div class="overview-table-wrap">' +
        '<table class="pipeline-table">' +
          '<thead><tr>' +
            '<th style="width:28px">#</th>' +
            '<th>Table</th>' +
            '<th style="width:90px">Type</th>' +
            '<th style="width:80px">Size</th>' +
            '<th style="width:120px">Last maint.</th>' +
            '<th style="width:36px"></th>' +
          '</tr></thead>' +
          '<tbody>' + tableRowsHtml + '</tbody>' +
        '</table>' +
      '</div>' +
      showMoreBtn +
    '</div>' +

    '<div class="overview-section">' +
      '<div class="overview-section-header">Maintenance health' +
        (overviewSchemaFilter ? ' — ' + esc(overviewSchemaFilter) : '') + '</div>' +
      '<div class="overview-health">' +
        MAINT_BUCKETS.map(([k, label]) =>
          '<span class="schema-pill health-chip' + (overviewMaintFilter === k ? ' schema-pill-active' : '') +
            '" data-bucket="' + k + '" title="Click to list these tables">' + label + ' <strong>' + bucketCounts[k] + '</strong></span>'
        ).join('') +
      '</div>' +
    '</div>' +

    schemaSection;

  // ── Apply inline styles (bypass CSS loading issues in VS Code webview) ────────
  _styleOverviewDOM(body);

  body.scrollTop = bodyScroll;
  const newWrap = /** @type {HTMLElement|null} */ (body.querySelector('.overview-table-wrap'));
  if (newWrap) newWrap.scrollTop = tableScroll;
  if (focusedId) {
    const el = /** @type {any} */ (document.getElementById(focusedId));
    if (el) {
      el.focus();
      if (selStart !== null && typeof el.setSelectionRange === 'function') el.setSelectionRange(selStart, selEnd);
    }
  }

  // ── Event listeners ──────────────────────────────────────────────────────────

  document.getElementById('overview-table-filter')?.addEventListener('input', function () {
    overviewTableFilter  = /** @type {HTMLInputElement} */ (this).value;
    overviewVisibleCount = 15;
    renderOverviewModal();
  });

  document.getElementById('overview-schema-select')?.addEventListener('change', function () {
    overviewSchemaFilter = /** @type {HTMLSelectElement} */ (this).value;
    overviewTableFilter  = '';
    overviewVisibleCount = 15;
    renderOverviewModal();
  });

  body.querySelectorAll('.schema-pill[data-schema]').forEach(pill => {
    pill.addEventListener('click', () => {
      const s = /** @type {HTMLElement} */ (pill).dataset.schema ?? '';
      overviewSchemaFilter = overviewSchemaFilter === s ? '' : s;
      overviewTableFilter  = '';
      overviewVisibleCount = 15;
      renderOverviewModal();
    });
  });

  document.getElementById('overview-analyze')?.addEventListener('click', () => {
    overviewComputing    = true;
    overviewBatchDone    = 0;
    overviewBatchTotal   = unmeasuredInScope.length;
    renderOverviewModal();
    post({
      type: 'computeOverviewBatch',
      lakehouseId: lhid,
      workspaceId: wsid,
      tables: unmeasuredInScope.map(t => ({ name: t.name, schema: t.schema })),
    });
  });

  document.getElementById('overview-refresh-all')?.addEventListener('click', () => {
    // Largest first, so the ranking the user is looking at is corrected first;
    // never-measured tables go last.
    const tables = [...sortedBySize, ...unmeasuredInScope];
    overviewComputing  = true;
    overviewBatchDone  = 0;
    overviewBatchTotal = tables.length;
    for (const t of sortedBySize) overviewRefreshingKeys.add(tableKey(t));
    renderOverviewModal();
    post({
      type: 'computeOverviewBatch',
      lakehouseId: lhid,
      workspaceId: wsid,
      tables: tables.map(t => ({ name: t.name, schema: t.schema })),
    });
  });

  document.getElementById('overview-cancel')?.addEventListener('click', () => {
    post({ type: 'cancelOverviewBatch' });
    overviewComputing = false;
    overviewRefreshingKeys.clear();
    renderOverviewModal();
  });

  /** Applies a status filter and brings the list into view (the health chips
   *  sit below it, so without the scroll a click would seem to do nothing). */
  const applyMaintFilter = (/** @type {string} */ bucket) => {
    overviewMaintFilter  = bucket;
    overviewVisibleCount = 15;
    renderOverviewModal();
    document.getElementById('overview-tables-section')?.scrollIntoView({ block: 'start' });
  };

  document.getElementById('overview-maint-filter')?.addEventListener('change', function () {
    applyMaintFilter(/** @type {HTMLSelectElement} */ (this).value);
  });

  body.querySelectorAll('.health-chip[data-bucket]').forEach(chip => {
    chip.addEventListener('click', () => {
      const b = /** @type {HTMLElement} */ (chip).dataset.bucket ?? '';
      applyMaintFilter(overviewMaintFilter === b ? '' : b);
    });
  });

  document.getElementById('overview-bulk-stop')?.addEventListener('click', () => {
    post({ type: 'cancelBulkMaintenance', lakehouseId: lhid });
  });
  document.getElementById('overview-bulk-show-failed')?.addEventListener('click', () => applyMaintFilter('failed'));
  document.getElementById('overview-bulk-dismiss')?.addEventListener('click', () => {
    overviewBulk = null;
    renderOverviewModal();
  });

  document.getElementById('overview-show-all')?.addEventListener('click', () => {
    overviewVisibleCount = Number.MAX_SAFE_INTEGER;
    renderOverviewModal();
  });

  document.getElementById('overview-show-more')?.addEventListener('click', () => {
    overviewVisibleCount += 15;
    renderOverviewModal();
  });

  body.querySelectorAll('.overview-row-maint').forEach(btn => {
    btn.addEventListener('click', () => {
      const tr     = /** @type {HTMLElement} */ (btn.closest('tr'));
      const tname  = tr?.dataset.tname   ?? '';
      const schema = tr?.dataset.tschema ?? '';
      openMaintenanceModal(lhid, wsid, tname, schema);
    });
  });

  body.querySelectorAll('.overview-row-refresh').forEach(btn => {
    btn.addEventListener('click', () => {
      const el     = /** @type {HTMLElement} */ (btn);
      const tname  = el.dataset.tname  ?? '';
      const tschema = el.dataset.tschema ?? '';
      const key    = tschema ? tschema + '.' + tname : tname;
      overviewRefreshingKeys.add(key);
      renderOverviewModal();
      post({
        type: 'computeOverviewBatch',
        lakehouseId: lhid,
        workspaceId: wsid,
        tables: [{ name: tname, schema: tschema || undefined }],
      });
    });
  });

  document.getElementById('overview-maint-all')?.addEventListener('click', () => {
    openBulkMaintenanceDialog(lhid, wsid, visibleRows);
  });
}

function openBulkMaintenanceDialog(
  /** @type {string} */ lhid,
  /** @type {string} */ wsid,
  /** @type {any[]}   */ tables,
) {
  const existing = document.getElementById('bulk-maint-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'bulk-maint-overlay';
  overlay.className = 'modal-overlay';
  overlay.style.zIndex = '1100';
  overlay.innerHTML =
    '<div class="modal" style="width:400px">' +
      '<h3>🔧 Bulk Maintenance — ' + tables.length + ' tables</h3>' +
      '<p class="muted text-xs" style="margin-bottom:12px">Runs on the ' + tables.length + ' tables listed, a limited number at a time' +
        ' (setting <code>fabricPulse.maintenanceConcurrency</code>, default 15): the next table starts as soon as one finishes.' +
        ' Progress is shown above the table list.</p>' +
      '<div class="maint-option">' +
        '<label class="maint-check-label"><input type="checkbox" id="bulk-vorder" checked /><strong>V-Order</strong></label>' +
        '<span class="muted text-xs">Optimize read performance (bin compaction)</span>' +
      '</div>' +
      '<div class="maint-option">' +
        '<label class="maint-check-label"><input type="checkbox" id="bulk-vacuum" /><strong>Vacuum</strong></label>' +
        '<span class="muted text-xs">Remove unreferenced old files</span>' +
      '</div>' +
      '<div id="bulk-vacuum-opts" class="hidden" style="margin-left:22px;margin-bottom:8px">' +
        '<label>Retention <span class="muted text-xs">(days)</span></label>' +
        '<input type="number" id="bulk-retention-days" value="7" min="1" max="365" style="width:80px" />' +
      '</div>' +
      '<div class="modal-actions">' +
        '<button class="btn btn-secondary" id="bulk-cancel">Cancel</button>' +
        '<button class="btn btn-primary" id="bulk-run">Run on ' + tables.length + ' tables</button>' +
      '</div>' +
    '</div>';

  document.body.appendChild(overlay);

  const vacuumCb   = /** @type {HTMLInputElement} */ (document.getElementById('bulk-vacuum'));
  const vacuumOpts = document.getElementById('bulk-vacuum-opts');
  vacuumCb.addEventListener('change', () => vacuumOpts.classList.toggle('hidden', !vacuumCb.checked));

  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.getElementById('bulk-cancel').addEventListener('click', () => overlay.remove());

  document.getElementById('bulk-run').addEventListener('click', () => {
    const vOrder = /** @type {HTMLInputElement} */ (document.getElementById('bulk-vorder')).checked;
    const vacuum = vacuumCb.checked;
    const daysEl = /** @type {HTMLInputElement|null} */ (document.getElementById('bulk-retention-days'));
    const days   = daysEl ? Math.max(1, Math.min(365, parseInt(daysEl.value, 10) || 7)) : 7;
    const vacuumRetention = vacuum ? days + ':00:00:00' : undefined;

    // No local "running" state: the extension answers with the first progress
    // message straight away (or a warning if a run is already in progress).
    overlay.remove();

    post({
      type: 'runBulkMaintenance',
      lakehouseId: lhid,
      workspaceId: wsid,
      tables: tables.map(t => ({ name: t.name, schema: t.schema })),
      vOrder,
      vacuum,
      vacuumRetention,
    });
  });
}

// ── Toast ─────────────────────────────────────────────────────────────────────
let toastTimer = 0;
function showToast(/** @type {string} */ msg, /** @type {string} */ level = 'info') {
  dom.toast.textContent = msg;
  dom.toast.className = `toast toast-${level}`;
  dom.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dom.toast.classList.add('hidden'), 4000);
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function formatRelative(/** @type {string} */ iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1)  return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  if (h < 24)    return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30)    return `${d}d ago`;
  return `${Math.floor(d / 30)}mo ago`;
}

function truncate(/** @type {string} */ s, /** @type {number} */ max) {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** Maintenance-health buckets, in display order. */
const MAINT_BUCKETS = /** @type {Array<[string, string]>} */ ([
  ['failed',     '❌ Failed'],
  ['inprogress', '🔄 In progress'],
  ['completed',  '✅ Optimized'],
  ['never',      '⚪ Never'],
]);

/** List heading when filtered on a bucket. */
const MAINT_TITLES = /** @type {Record<string, string>} */ ({
  failed:     'Failed tables',
  inprogress: 'Tables in progress',
  completed:  'Optimized tables',
  never:      'Never-maintained tables',
});

function bucketLabel(/** @type {string} */ bucket) {
  const hit = MAINT_BUCKETS.find(([k]) => k === bucket);
  return hit ? hit[1].replace(/^\S+\s/, '') : bucket;   // label without its emoji
}

/** Maps a stored status ("Optimize + Vacuum — Failed") to a health bucket.
 *  Every table lands in exactly one, so the chips add up to the table count —
 *  previously Cancelled, Deduped, NotStarted and Timeout were counted nowhere. */
function maintBucket(/** @type {any} */ t) {
  const s = t.maintenanceStatus;
  if (!s) return 'never';
  if (s.includes('Failed') || s.includes('Cancelled')) return 'failed';     // needs a re-run
  if (s.includes('Completed') || s.includes('Deduped')) return 'completed'; // Deduped: same job already ran
  return 'inprogress';                                                      // InProgress, NotStarted (queued), Timeout
}

function isMeasured(/** @type {any} */ t) {
  return t.sizeBytes != null && t.sizeBytes >= 0;
}

/** Bulk maintenance block: stacked bar (done in green, failed in red, unknown in
 *  grey) plus counts, with Stop while running and a summary once finished. */
function bulkProgressHtml(/** @type {any} */ b) {
  const done = b.completed + b.failed + b.unknown;
  const pct  = (/** @type {number} */ n) => (b.total > 0 ? (n / b.total) * 100 : 0).toFixed(2) + '%';
  const seg  = (/** @type {number} */ n, /** @type {string} */ color) =>
    n > 0 ? '<div style="height:100%;width:' + pct(n) + ';background:' + color + ';transition:width 0.3s ease"></div>' : '';

  let headline;
  if (!b.finished) {
    headline = b.stopping
      ? '⏸ Stopping — waiting for ' + b.running + ' running job' + (b.running === 1 ? '' : 's') + ' to finish'
      : '🔧 ' + esc(b.desc) + ' — ' + done + ' / ' + b.total;
  } else {
    headline = (b.queued > 0 ? '⏹ Stopped' : '✔ Finished') + ' — ' + esc(b.desc) + ' on ' + done + ' / ' + b.total + ' tables';
  }

  const counts = [
    '<span title="Completed">✅ ' + b.completed + '</span>',
    '<span title="Failed, cancelled, or could not start">❌ ' + b.failed + '</span>',
    b.unknown ? '<span title="No final status (still running after the follow window, or no job id)">❔ ' + b.unknown + '</span>' : '',
    !b.finished ? '<span title="Running now (max ' + b.concurrency + ' at a time)">🔄 ' + b.running + ' running</span>' : '',
    b.queued ? '<span title="Not started yet">⏳ ' + b.queued + (b.finished ? ' not started' : ' queued') + '</span>' : '',
  ].filter(Boolean).join('<span class="muted"> · </span>');

  const buttons = !b.finished
    ? (b.stopping ? '' : '<button class="btn btn-secondary" id="overview-bulk-stop" style="font-size:11px;padding:1px 8px"' +
        ' title="No new table starts; jobs already running finish">■ Stop</button>')
    : (b.failed > 0 ? '<button class="btn btn-secondary" id="overview-bulk-show-failed" style="font-size:11px;padding:1px 8px">Show failed</button>' : '') +
      '<button class="btn-icon" id="overview-bulk-dismiss" title="Dismiss" style="font-size:12px;padding:0 4px">✕</button>';

  return '<div class="bulk-maint-block" style="border:1px solid #3c3c3c;border-radius:6px;padding:8px 10px;margin:0 0 10px">' +
    '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;margin-bottom:6px">' +
      '<span style="font-weight:600">' + headline + '</span>' +
      '<span style="display:flex;align-items:center;gap:6px">' + buttons + '</span>' +
    '</div>' +
    '<div style="display:flex;height:6px;background:#3c3c3c;border-radius:3px;overflow:hidden">' +
      seg(b.completed, '#3fb950') + seg(b.failed, '#f85149') + seg(b.unknown, '#8b949e') +
    '</div>' +
    '<div class="text-xs" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:5px">' + counts + '</div>' +
  '</div>';
}

function tableKey(/** @type {any} */ t) {
  return t.schema ? `${t.schema}.${t.name}` : t.name;
}

function formatBytes(/** @type {number} */ n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function esc(/** @type {string} */ s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Splitter drag-to-resize ────────────────────────────────────────────────────
{
  let dragging = false;
  let startY = 0;
  let startH = 0;

  dom.tablesSplitter.addEventListener('mousedown', (/** @type {MouseEvent} */ e) => {
    e.preventDefault();
    dragging = true;
    startY = e.clientY;
    startH = dom.tablesPanel.offsetHeight;
    dom.tablesSplitter.classList.add('active');
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
  });

  document.addEventListener('mousemove', (/** @type {MouseEvent} */ e) => {
    if (!dragging) return;
    const delta = startY - e.clientY; // dragging up = bigger panel
    const newH = Math.max(80, Math.min(window.innerHeight * 0.8, startH + delta));
    dom.tablesPanel.style.height = newH + 'px';
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    tablesPanelHeight = dom.tablesPanel.style.height || tablesPanelHeight;
    dom.tablesSplitter.classList.remove('active');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
post({ type: 'ready' });
