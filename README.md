# ⚡ FabricPulse

> Real-time pulse of your Microsoft Fabric pipelines — right inside VS Code.

![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85-007ACC?style=flat-square&logo=visualstudiocode)
![Version](https://img.shields.io/badge/Version-1.14.0-blue?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-00B4D8?style=flat-square)
![Status](https://img.shields.io/badge/Status-Active-brightgreen?style=flat-square)

---

## What is FabricPulse?

FabricPulse is a VS Code extension for data engineers working with Microsoft Fabric. It brings pipeline monitoring directly into your development environment — no context switching, no slow portal, no waiting for Power BI to load.

You choose which pipelines matter. FabricPulse watches them, stores their history locally, and alerts you when something goes wrong.

---

## Features

| | Feature | Description |
|---|---|---|
| 📋 | **Dashboard** | Overview of all your pipelines with color-coded status, live filtering by workspace and name |
| 📅 | **Calendar** | Everything that runs, on an Outlook-style week/day calendar with the dashboard's filters: recorded runs from start to end, upcoming scheduled runs up to the item's average duration |
| ⭐ | **Favorites** | Pin key pipelines. "Favorites only" view — loaded first on startup |
| 📊 | **History** | Duration chart, success rate, run table — stored locally in SQLite |
| 🔔 | **Alerts** | Native VS Code notifications on failure or threshold breach. Configurable daily report |
| 📜 | **Notification history** | Every error, warning and result kept in a sidebar view with an unread badge — review what you missed, even after a restart |
| ⚡ | **Quick Actions** | Re-run, Copy Run ID, Open in Fabric, View History — directly from the table |
| 🧠 | **Pattern Detection** | Detects if a pipeline frequently fails on the same day or time range |
| 🏢 | **Multi-tenant** | Manage multiple Azure tenants / clients from a single panel |
| 📤 | **Export** | CSV or JSON export of run history for client reports |
| 📝 | **Annotations** | Manual notes on specific dates to correlate performance with deployments |
| 🧮 | **Semantic Models** | Monitor Power BI / Fabric Semantic Model refreshes and statuses |
| 📓 | **Notebooks** | Monitor Fabric Notebook runs (durations, statuses), trigger runs, and view history |
| 📦 | **Copy Jobs** | Monitor Fabric Copy Job runs, next scheduled run, trigger on demand, and view full history |
| 🧪 | **dbt Jobs** *(preview)* | Monitor Fabric dbt Job runs and next scheduled run (read-only — dbt jobs in preview can't be triggered via the Fabric API) |
| 🗄️ | **Lakehouses** | Browse lakehouses, inspect Delta tables, compute table size, refresh sizes on demand, and run Optimize/Vacuum maintenance — in bulk with a concurrency limit and live progress, filterable by maintenance status |
| 🕸️ | **Lakehouse lineage** | Upstream and downstream graph of a lakehouse through OneLake shortcuts and mirrored databases, out to external storage |
| 🔢 | **Total Executions** | Total run count displayed per pipeline to gauge execution frequency |
| 🚀 | **Smart Loading** | Priority loading for favorites, configurable batching, instant cache on startup |
| 🚫 | **Workspace Blacklist** | Exclude workspaces from polling (by ID or name) to reduce noise |
| 📖 | **Documentation** | Built-in documentation page covering every feature and setting — open from the sidebar or command palette |

---

## Getting Started

### Prerequisites

- VS Code 1.85+
- Azure CLI installed and configured (`az login`)
- Access to a Microsoft Fabric workspace

### Installation

```bash
# From the marketplace (when available)
ext install evolve-data.fabricpulse

# From source
git clone https://github.com/Y0hannH/FabricPulse
cd FabricPulse
npm install
npm run compile
```

### First Run

1. Open the Command Palette (`Ctrl+Shift+P`)
2. Run `FabricPulse: Open Dashboard`
3. Add your tenant via `FabricPulse: Add Tenant`
4. Mark your critical pipelines as favorites ⭐

---

## Architecture

| Layer | Stack |
|---|---|
| Extension Host | TypeScript + VS Code Extension API |
| UI / Webview | Vanilla HTML/CSS/JS — native VS Code theming |
| Auth | Azure CLI (`az login`) + interactive browser fallback |
| API | Microsoft Fabric REST API v1 |
| Storage | SQLite (`sql.js`) via `globalStorageUri` |
| Alerting | VS Code Notification API + polling every 60s |

---

## Commands

| Command | Description |
|---|---|
| `fabricPulse.openDashboard` | Open the main dashboard |
| `fabricPulse.openCalendar` | Open the calendar of past and upcoming runs |
| `fabricPulse.openLakehouses` | Open the Lakehouse panel |
| `fabricPulse.openDocumentation` | Open the built-in documentation page |
| `fabricPulse.addTenant` | Add an Azure tenant |
| `fabricPulse.removeTenant` | Remove a saved tenant (its history and favorites are kept) |
| `fabricPulse.exportHistory` | Export CSV history for the selected pipeline |
| `fabricPulse.clearHistory` | Clear local history |

---

## Configuration

| Setting | Default | Description |
|---|---|---|
| `fabricPulse.pollingInterval` | `60` | Auto-refresh interval in seconds |
| `fabricPulse.retentionDays` | `90` | Number of days to retain run history |
| `fabricPulse.dailyReportTime` | `"18:00"` | Time for the daily summary report (HH:MM) |
| `fabricPulse.batchSize` | `5` | Number of pipelines fetched per batch |
| `fabricPulse.batchDelayMs` | `2500` | Delay between batches (ms) to avoid API rate limiting |
| `fabricPulse.batchThreshold` | `10` | Minimum number of stale pipelines to trigger batched loading |
| `fabricPulse.blacklistedWorkspaces` | `[]` | Workspaces excluded from polling (by ID or name) |
| `fabricPulse.maintenanceConcurrency` | `15` | Max table maintenance jobs running at once during bulk maintenance |

---

## Local Data & Privacy

FabricPulse does not collect any data. Everything is stored locally:

- **Run history**: SQLite in VS Code's `globalStorage` directory
- **Favorites, config and notification history**: VS Code `globalState`
- No telemetry, no backend, no external calls beyond the Fabric API

Default retention: **90 days**. Configurable in settings.

---

## Roadmap

### ✅ Foundation
Dashboard, favorites, history, alerts, multi-tenant, CSV/JSON export, pattern detection, annotations.

### ✅ Semantic Models & Performance
- Semantic Model support (Power BI / Fabric refreshes)
- Priority loading for favorites on startup
- Configurable batching with instant cache
- Workspace blacklist
- Total run count per pipeline
- Timezone fix on run timestamps

### ✅ Security & Bug Hardening
- SSRF prevention, UUID validation, webview message validation, XSS hardening
- Bounded globalState, transaction safety, fetch timeouts, retry caps
- 15+ bug fixes across all services

### ✅ Lakehouses
- Dedicated Lakehouse panel — browse lakehouses across workspaces
- Delta table browser, including schema-enabled lakehouses (via OneLake)
- On-demand table size (on-disk footprint), with per-table refresh button
- Table maintenance — Optimize (V-Order) and Vacuum, with background job tracking
- Overview modal — ranked table sizes, storage analysis, maintenance health, schema breakdown
- Table name filter and individual size refresh in the Overview

### ✅ Notebooks
- Fabric Notebooks support (runs, durations, statuses) in the main dashboard
- Trigger on-demand runs, fetch history, schedule-based "Next Run", and favorites — same actions as pipelines
- Unified type filter across pipelines, notebooks, and semantic models

### ✅ Copy Jobs & dbt Jobs
- Fabric Copy Job support — full parity with pipelines (runs, "Next Run", trigger on demand, history, favorites)
- Fabric dbt Job support *(preview)* — runs and "Next Run" (read-only: the Fabric API doesn't support triggering dbt jobs in preview)
- Unified type filter extended to copy jobs and dbt jobs

### 🔲 Spark Jobs
- Spark Job Definition support (runs, durations, statuses)

### 🔲 Run Analysis
- Compare two runs of the same pipeline (parameters, durations, logs)
- Configuration diff between executions

### 🔲 Sharing & Cross-tenant
- Static HTML report export (for client sharing)
- "Pinned Items" cross-tenant panel: monitor favorites from multiple tenants in a single view

---

## Contributing

The project is under active development. Contributions will be welcome once the repo is published.

- Fork → branch → PR
- Open an issue to discuss a feature before coding
- Follow the existing naming conventions

---

## License

MIT © 2025 [Evolve](https://evolve-data.fr) — Yohann

---

*Built with ♥ by Evolve*
