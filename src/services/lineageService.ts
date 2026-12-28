import type {
  FabricItemInfo,
  LakehouseShortcut,
  LineageEdge,
  LineageGraph,
  LineageNode,
  LineageShortcutRef,
  MirrorSource,
} from '../models/types';

/** The slice of FabricApiService the lineage needs — an interface so the builder
 *  can be driven by a fake in a script, without a tenant. */
export interface LineageApi {
  getShortcuts(tenantId: string, workspaceId: string, itemId: string): Promise<LakehouseShortcut[]>;
  getItem(
    tenantId: string,
    workspaceId: string,
    itemId: string,
  ): Promise<FabricItemInfo | undefined>;
  getMirroredDatabaseSource(
    tenantId: string,
    workspaceId: string,
    mirrorId: string,
  ): Promise<MirrorSource | undefined>;
}

export interface LineageRoot {
  workspaceId: string;
  workspaceName: string;
  id: string;
  displayName: string;
}

export interface LineageOptions {
  /** How many shortcut hops are followed from a lakehouse. Shortcut chains are
   *  rarely deeper than 2–3; the cap is a guard against cycles and runaway scans. */
  maxDepth?: number;
  concurrency?: number;
  /** Workspace display names keyed by lowercase id. */
  workspaceNames?: ReadonlyMap<string, string>;
  onProgress?: (scanned: number) => void;
  isCancelled?: () => boolean;
}

const itemNodeId = (workspaceId: string, itemId: string) =>
  `${workspaceId.toLowerCase()}/${itemId.toLowerCase()}`;

function areaOf(path: string): LineageShortcutRef['area'] {
  const root = path.split('/')[0];
  return root === 'Tables' || root === 'Files' ? root : 'Other';
}

/** Splits a storage location into the part that identifies where the data lives
 *  (host + container) and the path inside it. Shortcuts are grouped on the first
 *  part: a lakehouse with 60 shortcuts into one ADLS container is one node, not 60
 *  — a node per path made the graph unreadable. */
function splitLocation(location: string): { store: string; subpath: string } {
  const parts = location
    .replace(/^[a-z0-9+.-]+:\/\//i, '')
    .split('/')
    .filter(Boolean);
  return { store: parts.slice(0, 2).join('/'), subpath: parts.slice(2).join('/') };
}

async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Builds the shortcut / mirroring lineage around a set of lakehouses.
 *
 *  Each root's shortcuts are read (upstream), and every lakehouse found as a
 *  shortcut target is read in turn, level by level, up to maxDepth. Because the
 *  roots are all the lakehouses the panel already lists, the consumers of a
 *  lakehouse (downstream) show up too — but only those among the roots: finding
 *  every consumer in the tenant would mean scanning every lakehouse of it.
 *
 *  Never throws for a single bad item: an unreadable lakehouse or an unknown
 *  mirror source becomes a warning and the rest of the graph is still returned. */
export async function buildLineage(
  api: LineageApi,
  tenantId: string,
  roots: LineageRoot[],
  options: LineageOptions = {},
): Promise<LineageGraph> {
  const maxDepth = options.maxDepth ?? 4;
  const concurrency = options.concurrency ?? 4;

  const nodes = new Map<string, LineageNode>();
  const edges = new Map<string, LineageEdge>();
  const warnings: string[] = [];
  const scanned = new Set<string>();
  /** One lookup per item even when many shortcuts point at it concurrently. */
  const itemLookups = new Map<string, Promise<LineageNode>>();
  const mirrorsExpanded = new Set<string>();

  const workspaceName = (workspaceId: string) =>
    options.workspaceNames?.get(workspaceId.toLowerCase()) ?? workspaceId.slice(0, 8);

  const addEdge = (
    from: string,
    to: string,
    kind: LineageEdge['kind'],
    ref?: LineageShortcutRef,
  ) => {
    const key = `${kind}|${from}|${to}`;
    let edge = edges.get(key);
    if (!edge) {
      edge = { from, to, kind, shortcuts: [] };
      edges.set(key, edge);
    }
    if (ref) edge.shortcuts.push(ref);
  };

  for (const root of roots) {
    const id = itemNodeId(root.workspaceId, root.id);
    nodes.set(id, {
      id,
      kind: 'lakehouse',
      label: root.displayName,
      workspaceId: root.workspaceId,
      workspaceName: root.workspaceName,
      itemId: root.id,
      itemType: 'Lakehouse',
      status: 'ok',
    });
  }

  const resolveItem = (workspaceId: string, itemId: string): Promise<LineageNode> => {
    const id = itemNodeId(workspaceId, itemId);
    const known = nodes.get(id);
    if (known) return Promise.resolve(known);

    let lookup = itemLookups.get(id);
    if (!lookup) {
      lookup = (async () => {
        let info: FabricItemInfo | undefined;
        try {
          info = await api.getItem(tenantId, workspaceId, itemId);
        } catch (err) {
          warnings.push(`Could not read item ${id}: ${err instanceof Error ? err.message : err}`);
        }
        // Items the user can't read are folded into one node per workspace, for the
        // same reason as external stores: a node each would bury the graph.
        const unreadableId = `${workspaceId.toLowerCase()}/?`;
        const node: LineageNode = info
          ? {
              id,
              kind:
                info.type === 'Lakehouse'
                  ? 'lakehouse'
                  : info.type === 'MirroredDatabase'
                    ? 'mirror'
                    : 'item',
              label: info.displayName,
              workspaceId,
              workspaceName: workspaceName(workspaceId),
              itemId,
              itemType: info.type,
              status: 'ok',
            }
          : (nodes.get(unreadableId) ?? {
              id: unreadableId,
              kind: 'item',
              label: 'Inaccessible items',
              detail: `workspace ${workspaceName(workspaceId)}`,
              workspaceId,
              workspaceName: workspaceName(workspaceId),
              status: 'inaccessible',
            });
        nodes.set(node.id, node);
        return node;
      })();
      itemLookups.set(id, lookup);
    }
    return lookup;
  };

  /** A mirrored database is the end of the line inside Fabric: its upstream is the
   *  system it replicates from, which only its definition can tell. */
  const expandMirror = async (mirror: LineageNode): Promise<void> => {
    if (mirrorsExpanded.has(mirror.id) || !mirror.workspaceId || !mirror.itemId) return;
    mirrorsExpanded.add(mirror.id);
    try {
      const source = await api.getMirroredDatabaseSource(
        tenantId,
        mirror.workspaceId,
        mirror.itemId,
      );
      if (!source) {
        warnings.push(`Source of mirror "${mirror.label}" is unknown (definition not readable).`);
        return;
      }
      const id = `src:${mirror.id}`;
      nodes.set(id, {
        id,
        kind: 'source',
        label: source.type,
        detail: source.database,
        status: 'ok',
      });
      addEdge(id, mirror.id, 'mirror');
    } catch (err) {
      warnings.push(
        `Source of mirror "${mirror.label}": ${err instanceof Error ? err.message : err}`,
      );
    }
  };

  const scanLakehouse = async (node: LineageNode, depth: number): Promise<LineageNode[]> => {
    if (!node.workspaceId || !node.itemId) return [];
    let shortcuts: LakehouseShortcut[];
    try {
      shortcuts = await api.getShortcuts(tenantId, node.workspaceId, node.itemId);
    } catch (err) {
      warnings.push(
        `Shortcuts of "${node.label}" unreadable: ${err instanceof Error ? err.message : err}`,
      );
      return [];
    }

    const found: LineageNode[] = [];
    for (const shortcut of shortcuts) {
      const ref: LineageShortcutRef = {
        name: shortcut.name,
        path: shortcut.path,
        area: areaOf(shortcut.path),
      };

      if (shortcut.target.kind === 'external') {
        const { type, location } = shortcut.target;
        const { store, subpath } = splitLocation(location);
        const id = `ext:${type}:${store.toLowerCase()}`;
        if (!nodes.has(id)) {
          const [host, container] = store.split('/');
          nodes.set(id, {
            id,
            kind: 'external',
            label: type,
            detail: container ? `${container} · ${host}` : host,
            status: 'ok',
          });
        }
        ref.targetPath = subpath;
        addEdge(id, node.id, 'shortcut', ref);
        continue;
      }

      const upstream = await resolveItem(shortcut.target.workspaceId, shortcut.target.itemId);
      if (upstream.id === node.id) continue; // a lakehouse shortcut onto itself
      const targetPath =
        upstream.status === 'inaccessible'
          ? `${shortcut.target.itemId.slice(0, 8)}…/${shortcut.target.path}`
          : shortcut.target.path;
      addEdge(upstream.id, node.id, 'shortcut', { ...ref, targetPath });

      if (upstream.kind === 'mirror') await expandMirror(upstream);
      if (upstream.kind === 'lakehouse' && depth < maxDepth && !scanned.has(upstream.id)) {
        found.push(upstream);
      }
    }
    return found;
  };

  let level = roots.map((r) => nodes.get(itemNodeId(r.workspaceId, r.id))!);
  for (let depth = 0; level.length > 0 && !options.isCancelled?.(); depth++) {
    const todo = level.filter((n) => !scanned.has(n.id));
    todo.forEach((n) => scanned.add(n.id));

    const next = new Map<string, LineageNode>();
    await mapLimit(todo, concurrency, async (node) => {
      if (options.isCancelled?.()) return;
      for (const upstream of await scanLakehouse(node, depth)) {
        if (!scanned.has(upstream.id)) next.set(upstream.id, upstream);
      }
      options.onProgress?.(scanned.size);
    });
    level = [...next.values()];
  }

  return { nodes: [...nodes.values()], edges: [...edges.values()], warnings };
}

/** The part of a graph that matters to one lakehouse: everything upstream of it
 *  and everything downstream of it, along edge direction only. Cousins (another
 *  consumer of the same mirror) are left out on purpose — they aren't lineage. */
export function focusLineage(graph: LineageGraph, focusId: string): LineageGraph {
  const reach = (start: string, step: (e: LineageEdge) => [string, string]): Set<string> => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      const at = queue.shift()!;
      for (const edge of graph.edges) {
        const [from, to] = step(edge);
        if (from === at && !seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    return seen;
  };

  const upstream = reach(focusId, (e) => [e.to, e.from]);
  const downstream = reach(focusId, (e) => [e.from, e.to]);
  const keep = new Set([...upstream, ...downstream]);

  return {
    nodes: graph.nodes.filter((n) => keep.has(n.id)),
    edges: graph.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    warnings: graph.warnings,
  };
}
