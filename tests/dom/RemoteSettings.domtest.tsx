// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RemoteSettings } from '../../src/renderer/src/components/RemoteSettings';
import { useWorkspaceCatalog as store } from '../../src/renderer/src/stores/workspaceCatalog';
import { I18nProvider } from '../../src/renderer/src/i18n';

afterEach(() => { cleanup(); store.setState(store.getInitialState()); vi.unstubAllGlobals(); });
const configured = { configured: true, enabled: false, connected: false, workspaces: [], requests: [] };
function setup(status: ReturnType<typeof vi.fn>) {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { remote: { status }, getCurrentWorkspace: async () => 'D:\\work' } });
}
it('shows the login form when the main-process status API is ready', async () => {
  setup(vi.fn().mockResolvedValue(configured));
  render(<RemoteSettings />);
  await waitFor(() => expect(screen.getByLabelText('邮箱')).toBeTruthy());
  expect(screen.getByLabelText('密码')).toBeTruthy();
});
it('explains missing main IPC, stops the loading message and recovers on retry', async () => {
  const status = vi.fn().mockRejectedValueOnce(new Error("No handler registered for 'remote:status'" )).mockResolvedValue(configured);
  setup(status);
  render(<RemoteSettings />);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('完全退出 NEXUS'));
  expect(screen.queryByText('正在读取配置…')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新读取状态' }));
  await waitFor(() => expect(screen.getByLabelText('邮箱')).toBeTruthy());
  expect(screen.queryByRole('alert')).toBeNull();
});
it('shows a service initialization failure without a permanent loading state', async () => {
  setup(vi.fn().mockResolvedValue({ ...configured, configured: false, error: '系统安全存储不可用' }));
  render(<RemoteSettings />);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('系统安全存储不可用'));
  expect(screen.queryByText('正在读取配置…')).toBeNull();
});

const path = 'D:\\work';
const space = { id: 'a', name: 'Notes', path, projectId: 'p', isolation: 'local' as const, createdAt: 1 };
const catalog = {
  hostId: 'h',
  projects: [{ id: 'p', root: path, projectKey: 'p', name: 'Project', createdAt: 1 }],
  workspaces: [space, { ...space, id: 'b', name: 'Figures' }],
  sessionWorkspaces: {}
};
function signedIn(workspaceIds?: string[], workspaces: string[] = []) {
  const exposeCurrentWorkspace = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    remote: { status: async () => ({ ...configured, email: 'user@example.test', workspaces, workspaceIds }), exposeCurrentWorkspace },
    getCurrentWorkspace: async () => path,
    workspaceCatalog: async () => catalog
  } });
  return exposeCurrentWorkspace;
}

it('shows a shared-folder warning and targets the selected ID even after a same-path switch', async () => {
  const grant = signedIn(['a']);
  store.setState({ catalog, activeWorkspaceId: 'a' });
  render(<RemoteSettings />);
  const notes = await screen.findByRole('checkbox', { name: /Notes/ }) as HTMLInputElement;
  expect(notes.checked).toBe(true);
  expect(screen.getByText(/共享.*文件/)).toBeTruthy();
  await act(async () => fireEvent.click(notes));
  expect(grant).toHaveBeenCalledExactlyOnceWith(false, 'a');
  await act(async () => store.setState({ activeWorkspaceId: 'b' }));
  const figures = screen.getByRole('checkbox', { name: /Figures/ }) as HTMLInputElement;
  expect(figures.checked).toBe(false);
  await act(async () => fireEvent.click(figures));
  expect(grant).toHaveBeenLastCalledWith(true, 'b');
});

it('never turns a missing selection or an old IPC handler into a path grant', async () => {
  const grant = signedIn();
  store.setState({ catalog, activeWorkspaceId: null });
  render(<RemoteSettings />);
  await screen.findByText('user@example.test');
  expect(screen.queryByRole('checkbox', { name: /允许手机/ })).toBeNull();
  await act(async () => store.setState({ activeWorkspaceId: 'b' }));
  expect((screen.getByRole('checkbox', { name: /Figures/ }) as HTMLInputElement).disabled).toBe(true);
  expect(grant).not.toHaveBeenCalled();
});

it('keeps existing path grants revocable without checking either same-folder workspace', async () => {
  const grant = signedIn([], [path]);
  store.setState({ catalog, activeWorkspaceId: 'a' });
  render(<RemoteSettings />);
  const legacy = await screen.findByRole('checkbox', { name: /旧版/ }) as HTMLInputElement;
  expect(legacy.checked).toBe(true);
  expect((screen.getByRole('checkbox', { name: /Notes/ }) as HTMLInputElement).checked).toBe(false);
  await act(async () => fireEvent.click(legacy));
  expect(grant).toHaveBeenCalledExactlyOnceWith(false);
});

it('keeps the legacy one-argument switch in an installation without a catalog', async () => {
  const grant = signedIn();
  delete window.electronAPI.workspaceCatalog;
  render(<RemoteSettings />);
  const checkbox = await screen.findByRole('checkbox', { name: /允许手机访问当前工作区/ });
  await act(async () => fireEvent.click(checkbox));
  expect(grant).toHaveBeenCalledExactlyOnceWith(true);
});

it('translates the scope and same-folder disclosure and skips an archived selection', async () => {
  signedIn([]);
  store.setState({ catalog, activeWorkspaceId: 'b' });
  localStorage.setItem('nexus_language', 'en');
  try {
    render(<I18nProvider><RemoteSettings /></I18nProvider>);
    expect(await screen.findByRole('checkbox', { name: /Allow phone access to this workspace.*Figures/ })).toBeTruthy();
    expect(screen.getByText(/share files/)).toBeTruthy();
    act(() => store.setState({ catalog: {
      ...catalog, workspaces: catalog.workspaces.map(w => ({ ...w, archivedAt: 1 }))
    } }));
    expect(screen.queryByRole('checkbox', { name: /Figures/ })).toBeNull();
  } finally {
    localStorage.removeItem('nexus_language');
  }
});

it('exposes direct phone writes only for explicitly shared workspaces and explains the scope', async () => {
  let writableWorkspaceIds: string[] = [];
  const setWorkspaceWriteAccess = vi.fn(async (allow: boolean, id: string) => {
    writableWorkspaceIds = allow ? [id] : [];
  });
  const status = async () => ({
    ...configured, email: 'user@example.test', workspaceIds: ['a'], workspaces: [path], writableWorkspaceIds
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    remote: { status, setWorkspaceWriteAccess },
    getCurrentWorkspace: async () => path, workspaceCatalog: async () => catalog
  } });
  store.setState({ catalog, activeWorkspaceId: 'b' });
  render(<RemoteSettings />);
  const query = { name: /手机直接编辑文件/ };
  const readOnly = await screen.findByRole('checkbox', query) as HTMLInputElement;
  expect(readOnly.disabled).toBe(true);
  expect(readOnly.checked).toBe(false);
  expect(screen.getByText(/还原.*提交/)).toBeTruthy();
  expect(setWorkspaceWriteAccess).not.toHaveBeenCalled();
  act(() => store.setState({ activeWorkspaceId: 'a' }));
  const toggle = screen.getByRole('checkbox', query) as HTMLInputElement;
  expect(toggle.disabled).toBe(false);
  await act(async () => fireEvent.click(toggle));
  expect(setWorkspaceWriteAccess).toHaveBeenCalledExactlyOnceWith(true, 'a');
  expect(toggle.checked).toBe(true);
  await act(async () => fireEvent.click(toggle));
  expect(setWorkspaceWriteAccess).toHaveBeenLastCalledWith(false, 'a');
  expect(toggle.checked).toBe(false);
});

it('does not offer file writes through a legacy desktop API', async () => {
  signedIn(['a']);
  store.setState({ catalog, activeWorkspaceId: 'a' });
  render(<RemoteSettings />);
  await screen.findByRole('checkbox', { name: /Notes/ });
  expect(screen.queryByRole('checkbox', { name: /手机直接编辑文件/ })).toBeNull();
});
