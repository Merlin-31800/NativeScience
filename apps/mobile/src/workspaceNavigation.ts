export interface MobileWorkspace {
  id?: string;
  name: string;
  path: string;
  projectId?: string;
  projectName?: string;
}

export interface Selection {
  workspace?: string;
  session?: string;
  host?: string;
}
export const workspaceKey = (workspace: MobileWorkspace) =>
  workspace.id ?? workspace.path;
export function ownsSession(
  workspace: MobileWorkspace,
  session: string,
  owners: Record<string, string>,
) {
  return Object.hasOwn(owners, session) && owners[session] === workspace.id;
}
export function resolveNavigation(
  roots: MobileWorkspace[],
  selected: Selection,
) {
  const workspace = roots.find(
    (item) => workspaceKey(item) === selected.workspace,
  );
  return workspace
    ? { workspace, session: selected.session }
    : { workspace: roots[0] };
}

export function nextRecents(
  previous: string[],
  roots: MobileWorkspace[],
  active?: string,
) {
  const projects = new Set<string>();
  const result: string[] = [];
  for (const key of active ? [active, ...previous] : previous) {
    const root = roots.find((item) => workspaceKey(item) === key);
    if (!root || projects.has(root.projectId ?? key)) continue;
    projects.add(root.projectId ?? key);
    result.push(key);
    if (result.length === 3) break;
  }
  return result;
}

export function parseSessionLink(url: string): Selection | undefined {
  try {
    const link = new URL(url);
    const path =
      link.protocol === "nexus-mobile:"
        ? [link.host, link.pathname].join("/")
        : /^(https|http):$/.test(link.protocol)
          ? link.pathname
          : undefined;
    if (path === undefined) return;
    const parts = path.split("/").filter(Boolean);
    if (
      parts.length > 2 ||
      (parts.length && !["sessions", "session", "agent"].includes(parts[0]))
    )
      return;
    const session = parts[1]
      ? decodeURIComponent(parts[1])
      : link.searchParams.get("sessionId");
    if (!session || !/^[a-z0-9][a-z0-9_-]{0,199}$/i.test(session)) return;
    return {
      session,
      host: link.searchParams.get("hostId") || undefined,
      workspace: link.searchParams.get("workspaceId") || undefined,
    };
  } catch {
    return;
  }
}

export const RECENT_HEIGHT = 54;
export function launcherChoice(
  fromRight: number,
  aboveBottom: number,
  width: number,
  count: number,
) {
  const index = Math.floor(aboveBottom / RECENT_HEIGHT);
  return fromRight >= 0 && fromRight < width && index >= 0 && index < count
    ? index
    : -1;
}

interface NavStorage {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
}
export class NavigationMemory {
  private key: string;
  private storage: NavStorage;
  private writes = Promise.resolve();
  constructor(storage: NavStorage, device: string) {
    this.storage = storage;
    this.key = "nexus.location." + device;
  }
  async lastHost() {
    await this.writes.catch(() => {});
    return this.storage.getItemAsync(this.key);
  }
  async load(
    host: string,
  ): Promise<{ selection: Selection; recent: string[] }> {
    await this.writes.catch(() => {});
    const raw = await this.storage.getItemAsync(this.key + "." + host);
    const saved = raw ? JSON.parse(raw) : {};
    return {
      selection: {
        host,
        workspace:
          typeof saved?.workspace === "string" ? saved.workspace : undefined,
        session: typeof saved?.session === "string" ? saved.session : undefined,
      },
      recent: Array.isArray(saved?.recent)
        ? saved.recent
            .filter((key: unknown) => typeof key === "string")
            .slice(0, 3)
        : [],
    };
  }
  save(
    host: string,
    workspace: string,
    session: string | undefined,
    recent: string[],
  ) {
    const data = JSON.stringify({ workspace, session, recent });
    this.writes = this.writes
      .catch(() => {})
      .then(async () => {
        await this.storage.setItemAsync(this.key + "." + host, data);
        await this.storage.setItemAsync(this.key, host);
      });
    return this.writes;
  }
}
