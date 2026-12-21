import { useEffect, useState } from "react";
import type { RemoteStatus } from "@shared/remoteProtocol";
import { useI18n } from "../i18n";
import { useWorkspaceCatalog } from "../stores/workspaceCatalog";

const zh = {
  "Allow phone access to this workspace": "允许手机访问当前工作区",
  "Allow phones to edit files and make Git changes":
    "允许手机直接编辑文件和操作 Git",
  "Approved phones can auto-save files, stage or unstage changes, restore files and commit in this workspace.":
    "已授权的手机可以在当前工作区自动保存文件、暂存或取消暂存更改、还原文件和提交。",
  "First allow phone access to this workspace. Folder access alone does not allow writes.":
    "请先允许手机访问此工作区。仅开放旧版目录无法启用写入。",
  "Workspaces in this folder share files. Chats and approvals are separate.":
    "同一目录下的工作区共享文件，会话和审批权限各自独立。",
  "Select a workspace in the sidebar to share it with your phone.":
    "请先在侧栏选择要向手机开放的工作区。",
  "Restart the desktop app to use workspace permissions.":
    "请重启桌面应用以加载工作区授权功能。",
  "Legacy folder access": "旧版目录授权",
  "If only one workspace uses this folder, this permission allows access even when its workspace switch is off.":
    "目录只对应一个工作区时，即使关闭工作区开关，手机仍能通过这项授权访问。请单独撤销目录授权。",
};

export function RemoteSettings() {
  const api = window.electronAPI?.remote;
  const { lang } = useI18n();
  const t = (key: keyof typeof zh) =>
    lang === "zh" || lang === "zh-TW" ? zh[key] : key;
  const catalog = useWorkspaceCatalog((s) => s.catalog);
  const activeId = useWorkspaceCatalog((s) => s.activeWorkspaceId);
  const active = catalog?.workspaces.find(
    (w) =>
      w.id === activeId &&
      w.archivedAt == null &&
      catalog.projects.some(
        (p) => p.id === w.projectId && p.archivedAt == null,
      ),
  );
  const usesCatalog = !!(
    catalog ||
    activeId ||
    window.electronAPI?.workspaceCatalog
  );
  const [status, setStatus] = useState<RemoteStatus>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const [workspace, setWorkspace] = useState("");
  const refresh = async () => {
    try {
      if (!api) throw new Error("远程访问接口未加载");
      setStatus(await api.status());
      setLoadError("");
    } catch {
      setLoadError(
        "无法读取远程访问状态。请完全退出 NEXUS 后重新打开，以加载新版后台。",
      );
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      void refresh().catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    let current = true;
    setWorkspace("");
    void window.electronAPI
      ?.getCurrentWorkspace?.()
      .then((value) => {
        if (current) setWorkspace(value ?? "");
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [activeId]);
  async function run(action: () => Promise<unknown>, success = "") {
    setBusy(true);
    setMessage("");
    try {
      await action();
      setMessage(success);
      await refresh();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const button =
    "rounded-lg border border-neutral-300 px-3 py-2 text-sm hover:bg-neutral-100 disabled:opacity-40";
  return (
    <div className="p-8 max-w-2xl overflow-auto h-full space-y-5">
      <div>
        <h2 className="text-xl font-semibold">手机与远程访问</h2>
        <p className="text-sm text-neutral-500 mt-2">
          手机登录同一账号，即可连接这台电脑。任务在电脑上执行，请保持开机联网。
        </p>
      </div>
      {loadError ? (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-amber-700">
            {loadError}
          </p>
          <button
            type="button"
            className={button}
            onClick={() => void refresh()}
          >
            重新读取状态
          </button>
        </div>
      ) : !api || !status?.configured ? (
        <p role="status">
          {status?.error ?? (loading ? "正在读取配置…" : "远程访问暂不可用")}
        </p>
      ) : !status.email ? (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.login({ email, password })).then(() =>
              setPassword(""),
            );
          }}
        >
          <label className="block text-sm">
            邮箱
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="block w-full border rounded-lg p-2 mt-1"
            />
          </label>
          <label className="block text-sm">
            密码
            <input
              type="password"
              autoComplete="current-password"
              minLength={8}
              maxLength={128}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="block w-full border rounded-lg p-2 mt-1"
            />
          </label>
          <div className="flex gap-2">
            <button className={button} disabled={busy}>
              登录
            </button>
            <button
              type="button"
              className={button}
              disabled={busy || !email || password.length < 8}
              onClick={() =>
                void run(
                  () =>
                    api.register({
                      email,
                      password,
                      name: email.split("@")[0],
                    }),
                  "验证邮件已发送，请验证后登录。",
                )
              }
            >
              注册账号
            </button>
            <button
              type="button"
              className={button}
              disabled={busy || !email}
              onClick={() =>
                void run(
                  () => api.recover(email),
                  "如邮箱已注册，您会收到重置密码邮件。",
                )
              }
            >
              忘记密码
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="flex justify-between items-center">
            <span>{status.email}</span>
            <button
              className={button}
              disabled={busy}
              onClick={() =>
                void run(() => api.logout()).then(() => setPassword(""))
              }
            >
              退出账号
            </button>
          </div>
          {active ? (
            <label className="flex items-start gap-3 text-sm">
              <input
                type="checkbox"
                disabled={busy || !status.workspaceIds}
                checked={status.workspaceIds?.includes(active.id) ?? false}
                onChange={(e) =>
                  void run(() =>
                    api.exposeCurrentWorkspace(e.target.checked, active.id),
                  )
                }
              />
              <span>
                {t("Allow phone access to this workspace")} · {active.name}
                <span className="block text-xs text-neutral-500 break-all mt-1">
                  {active.path}
                </span>
                <span className="block text-xs text-neutral-500 mt-1">
                  {status.workspaceIds
                    ? t(
                        "Workspaces in this folder share files. Chats and approvals are separate.",
                      )
                    : t(
                        "Restart the desktop app to use workspace permissions.",
                      )}
                </span>
              </span>
            </label>
          ) : (
            usesCatalog && (
              <p className="text-sm text-neutral-500">
                {t(
                  "Select a workspace in the sidebar to share it with your phone.",
                )}
              </p>
            )
          )}
          {active &&
            status.writableWorkspaceIds &&
            typeof api.setWorkspaceWriteAccess === "function" && (
              <label className="flex items-start gap-3 text-sm pl-6">
                <input
                  type="checkbox"
                  disabled={busy || !status.workspaceIds?.includes(active.id)}
                  checked={status.writableWorkspaceIds.includes(active.id)}
                  onChange={(e) =>
                    void run(() =>
                      api.setWorkspaceWriteAccess(e.target.checked, active.id),
                    )
                  }
                />
                <span>
                  {t("Allow phones to edit files and make Git changes")}
                  <span className="block text-xs text-neutral-500 mt-1">
                    {t(
                      "Approved phones can auto-save files, stage or unstage changes, restore files and commit in this workspace.",
                    )}
                  </span>
                  {!status.workspaceIds?.includes(active.id) && (
                    <span className="block text-xs text-neutral-500 mt-1">
                      {t(
                        "First allow phone access to this workspace. Folder access alone does not allow writes.",
                      )}
                    </span>
                  )}
                </span>
              </label>
            )}
          {workspace &&
            (!usesCatalog || status.workspaces.includes(workspace)) && (
              <label className="flex items-start gap-3 text-sm">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={status.workspaces.includes(workspace)}
                  onChange={(e) =>
                    void run(() => api.exposeCurrentWorkspace(e.target.checked))
                  }
                />
                <span>
                  {usesCatalog
                    ? t("Legacy folder access")
                    : t("Allow phone access to this workspace")}
                  <span className="block text-xs text-neutral-500 break-all mt-1">
                    {workspace}
                  </span>
                  {usesCatalog && (
                    <span className="block text-xs text-neutral-500 mt-1">
                      {t(
                        "If only one workspace uses this folder, this permission allows access even when its workspace switch is off.",
                      )}
                    </span>
                  )}
                </span>
              </label>
            )}
          <label className="flex items-center gap-3 text-sm">
            <input
              type="checkbox"
              disabled={busy}
              checked={status.enabled}
              onChange={(e) => void run(() => api.enable(e.target.checked))}
            />
            开启远程访问
          </label>
          <p className="text-sm text-neutral-500">
            {status.connected
              ? "已连接中继，等待手机连接"
              : status.enabled
                ? "正在连接中继…"
                : "远程访问已关闭"}
            。开启后关闭窗口将保留托盘运行；从托盘选择“退出 NEXUS”会停止任务。
          </p>
          {status.error && (
            <p role="alert" className="text-amber-700">
              {status.error}
            </p>
          )}
          <div className="space-y-3">
            <h3 className="font-medium">手机授权</h3>
            {!status.requests.length && (
              <p className="text-sm text-neutral-500">
                在手机 App 登录后，选择这台电脑以申请连接。
              </p>
            )}
            {status.requests.map((request) => (
              <div
                key={request.phone.id}
                className="border rounded-xl p-4 space-y-2"
              >
                <div className="font-medium">{request.phone.name}</div>
                {request.status === "pending" ? (
                  <>
                    <p className="text-sm">请核对手机上显示的确认码：</p>
                    <div className="font-mono text-3xl tracking-widest">
                      {request.code}
                    </div>
                    <div className="flex gap-2">
                      <button
                        className={button}
                        disabled={busy}
                        onClick={() =>
                          void run(() => api.decide(request.phone.id, true))
                        }
                      >
                        与手机一致，允许连接
                      </button>
                      <button
                        className={button}
                        disabled={busy}
                        onClick={() =>
                          void run(() => api.decide(request.phone.id, false))
                        }
                      >
                        拒绝
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="flex justify-between items-center text-sm">
                    <span>
                      {request.status === "approved" ? "已授权" : "已撤销"}
                    </span>
                    {request.status === "approved" && (
                      <button
                        className={button}
                        disabled={busy}
                        onClick={() =>
                          void run(() => api.decide(request.phone.id, false))
                        }
                      >
                        撤销权限
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {message && (
        <p role="status" className="text-sm text-amber-700 break-words">
          {message}
        </p>
      )}
    </div>
  );
}
