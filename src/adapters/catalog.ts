import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { check } from '../errors.js';
import { safePath, verifyScope, type Scope } from '../scope.js';

// Private controller helpers. Each invocation must use a single already-approved
// profile and owner. Never log raw RPC results or expose either reader via MCP.
const origins = ['cli', 'vscode', 'exec', 'appServer'] as const;
const pageLimit = 50;
const maxPages = 20;
const maxSessions = pageLimit * maxPages;
const uuid = z.uuid().toLowerCase();
const threadHeader = z.object({
  cwd: z.string(),
  source: z.unknown(),
  parentThreadId: z.string().nullable(),
});
const sessionHeader = z.object({ cwd: z.string(), kind: z.string() });
const source = z.enum(origins);
const page = z.object({
  data: z.array(z.unknown()).max(pageLimit),
  nextCursor: z.string().min(1).max(4096).nullable(),
});
const listed = z.object({
  cwd: z.string(),
  id: uuid,
  parentThreadId: z.null(),
  source,
  status: z.object({ type: z.enum(['notLoaded', 'systemError', 'idle', 'active']) }),
});

type Page = { limit: number; cursor?: string };
export type CodexListRequest =
  | { method: 'thread/loaded/list'; params: Page }
  | {
      method: 'thread/list';
      params: Page & {
        currentAccountOnly: true;
        useStateDbOnly: true;
        archived: false;
        cwd: string[];
        sourceKinds: (typeof origins)[number][];
      };
    };
type Read<Request> = (request: Request, signal: AbortSignal) => unknown;

function display(provider: 'codex' | 'claude', count: number, complete: boolean) {
  // Aliases identify rows in this single display only. No alias is addressable.
  const matches = Array.from({ length: count }, (_, i) => ({
    provider,
    alias: provider + ' ' + (i + 1),
    availability: 'not connected' as const,
  }));
  return { matches, complete, ambiguous: !complete || count > 1 };
}

function directories(scope: Scope, nested: readonly string[]) {
  check(verifyScope(scope) && nested.length <= 20, 'SCOPE_UNVERIFIED');
  const paths = new Map([[scope.root, scope.seal]]);
  for (const relative of nested) {
    // This validates containment, Git boundaries and existing symlink parents.
    safePath(scope, relative);
    const dir = join(scope.root, relative);
    const stat = statSync(dir, { bigint: true });
    check(realpathSync.native(dir) === dir && stat.isDirectory(), 'SCOPE_UNVERIFIED');
    paths.set(dir, [stat.dev, stat.ino, stat.birthtimeNs].join(':'));
  }
  return { paths: [...paths.keys()], evidence: JSON.stringify([...paths]) };
}

async function bounded<T>(work: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort();
    timeout.reject(new Error('UNAVAILABLE'));
  }, 3000);
  try {
    return await Promise.race([work(controller.signal), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tagged 0.180.0 ThreadListParams and ThreadLoadedListParams have separate cursors.
 * listedAndLoaded is advisory corroboration only. The controller must still verify
 * the exact root, account and active owner before every independently authorized call. */
export async function codexInventory(
  scope: Scope,
  read: Read<CodexListRequest>,
  nested: readonly string[] = [],
) {
  try {
    const { paths: approved, evidence } = directories(scope, nested);
    const unchanged = () => {
      try {
        return directories(scope, nested).evidence === evidence;
      } catch {
        return false;
      }
    };
    const roots = new Map<string, boolean>();
    const loaded = new Set<string>();
    await bounded(async (signal) => {
      for (const method of ['thread/list', 'thread/loaded/list'] as const) {
        const cursors = new Set<string>();
        let cursor: string | null = null;
        do {
          check(!signal.aborted && unchanged() && cursors.size < maxPages, 'UNAVAILABLE');
          const params = cursor ? { limit: pageLimit, cursor } : { limit: pageLimit };
          const request: CodexListRequest =
            method === 'thread/loaded/list'
              ? { method, params }
              : {
                  method,
                  params: {
                    ...params,
                    currentAccountOnly: true,
                    useStateDbOnly: true,
                    archived: false,
                    cwd: [...approved],
                    sourceKinds: [...origins],
                  },
                };
          const raw = await read(request, signal);
          check(
            !signal.aborted &&
              raw &&
              typeof raw === 'object' &&
              'data' in raw &&
              Array.isArray(raw.data) &&
              raw.data.length <= pageLimit,
            'UNAVAILABLE',
          );
          const result = page.parse(raw);
          for (const value of result.data) {
            if (method === 'thread/loaded/list') {
              loaded.add(uuid.parse(value));
              continue;
            }
            const header = threadHeader.parse(value);
            if (
              !approved.includes(header.cwd) ||
              header.parentThreadId !== null ||
              !source.safeParse(header.source).success
            )
              continue;
            // Pick only root identity and status. Never use shared sessionId,
            // preview, name, turn history or an inferred task for matching.
            const item = listed.parse(value);
            const available = item.status.type === 'active' || item.status.type === 'idle';
            roots.set(item.id, available && roots.get(item.id) !== false);
          }
          cursor = result.nextCursor;
          if (cursor) {
            check(!cursors.has(cursor), 'UNAVAILABLE');
            cursors.add(cursor);
          }
        } while (cursor);
      }
    });
    check(unchanged(), 'SCOPE_UNVERIFIED');
    const intersection = new Set(
      [...roots].filter(([id, ok]) => ok && loaded.has(id)).map(([id]) => id),
    );
    return {
      ...display('codex', roots.size, true),
      listedAndLoaded: (id: string) => unchanged() && intersection.has(id.toLowerCase()),
    };
  } catch {
    // A missing page or stale workspace invalidates the whole observation.
    return { ...display('codex', 0, false), listedAndLoaded: (_id: string) => false };
  }
}

const session = z.object({
  kind: z.enum(['interactive', 'background']),
  startedAt: z.int().nonnegative(),
  state: z.enum(['working', 'blocked', 'done', 'failed', 'stopped']).optional(),
  sessionId: uuid.optional(),
});

/** Claude Code's documented agent-view JSON. --cwd includes descendants, so
 * intersect again with the approved exact directory. A job may have no process. */
export async function claudeInventory(scope: Scope, read: Read<['agents', '--json', '--cwd', string]>) {
  try {
    const [root] = directories(scope, []).paths;
    const rows = await bounded(async (signal) => read(['agents', '--json', '--cwd', root], signal));
    check(verifyScope(scope) && Array.isArray(rows) && rows.length <= maxSessions, 'UNAVAILABLE');
    const seen = new Set<string>();
    let unidentified = 0;
    for (const value of rows) {
      const header = sessionHeader.parse(value);
      if (header.cwd !== root || header.kind === 'shell') continue;
      const row = session.parse(value);
      if (row.kind === 'background') {
        check(row.state, 'UNAVAILABLE');
        if (row.state !== 'working' && row.state !== 'blocked') continue;
      }
      if (row.sessionId) seen.add(row.sessionId);
      else unidentified++;
    }
    return display('claude', seen.size + unidentified, unidentified === 0);
  } catch {
    return display('claude', 0, false);
  }
}
