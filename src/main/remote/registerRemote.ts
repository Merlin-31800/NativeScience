import { ipcMain } from "electron";
import { z } from "zod";
import type { RemoteService } from "./RemoteService";
import { remoteSessionScopeSchema, type RemoteStatus } from "../../shared/remoteProtocol";
export function registerRemoteIPC(
  service: () => RemoteService | undefined,
  unavailable: () => string | undefined,
  onLogout?: () => void,
): void {
  const use = () => {
    const value = service();
    if (!value) throw new Error(unavailable() ?? "远程服务未配置");
    return value;
  };
  ipcMain.handle(
    "remote:status",
    (): RemoteStatus =>
      service()?.status() ?? {
        configured: false,
        enabled: false,
        connected: false,
        error: unavailable() ?? "尚未配置远程服务地址",
        workspaces: [],
        requests: [],
      },
  );
  const credentials = z
    .object({
      email: z.string().email().max(254),
      password: z.string().min(8).max(128),
    })
    .strict();
  ipcMain.handle("remote:login", (_, input) =>
    use().login(credentials.parse(input)),
  );
  ipcMain.handle("remote:register", (_, input) =>
    use().register(
      credentials
        .extend({ name: z.string().trim().min(1).max(80) })
        .parse(input),
    ),
  );
  ipcMain.handle("remote:recover", (_, email) =>
    use().recover(z.string().email().parse(email)),
  );
  ipcMain.handle("remote:logout", () => {
    onLogout?.();
    return use().logout();
  });
  ipcMain.handle("remote:enable", (_, value) =>
    use().enable(z.boolean().parse(value)),
  );
  ipcMain.handle("remote:expose-workspace", (_, value, workspaceId) =>
    use().exposeCurrentWorkspace(z.boolean().parse(value), z.string().min(1).max(200).optional().parse(workspaceId)),
  );
  ipcMain.handle("remote:workspace-write", (_, value, workspaceId) =>
    use().setWorkspaceWriteAccess(
      z.boolean().parse(value),
      remoteSessionScopeSchema.shape.workspaceId.unwrap().parse(workspaceId),
    ),
  );
  ipcMain.handle("remote:decide", (_, input) => {
    const p = z
      .object({ phoneId: z.string().uuid(), approved: z.boolean() })
      .strict()
      .parse(input);
    return use().decide(p.phoneId, p.approved);
  });
}
