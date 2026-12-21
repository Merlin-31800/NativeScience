import { BrowserWindow, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { RemoteService } from '../remote/RemoteService';
import { registerRemoteIPC } from '../remote/registerRemote';
import type { AgentHostClient } from './AgentHostClient';

/** Hidden test window uses the real shipping preload and ipcRenderer transport. */
export async function runRemoteIpcSmoke(host: AgentHostClient, userData: string, preload: string) {
  let service: RemoteService | undefined;
  registerRemoteIPC(() => service, () => '服务正在初始化');
  const window = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false } });
  const status = () => window.webContents.executeJavaScript('window.electronAPI.remote.status()');
  try {
    await window.loadURL('data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">');
    const before = await status();
    assert.equal(before.configured, false);
    assert.equal(before.error, '服务正在初始化');
    service = new RemoteService(process.env.NEXUS_SMOKE_ORIGIN ?? 'https://117.72.101.76', join(userData, 'remote-ipc-vault.enc'), host, () => userData, () => {});
    await service.init();
    const ready = await status();
    assert.equal(ready.configured, true);
    assert.equal(ready.enabled, false);
    assert.equal(ready.email, undefined);
    await assert.rejects(window.webContents.executeJavaScript('window.electronAPI.remote.login({email:"invalid",password:"invalid"})'));
    await window.webContents.executeJavaScript('window.electronAPI.remote.exposeCurrentWorkspace(true)');
    assert.deepEqual((await status()).workspaces, [userData]);
    return { passed: true, actualPreload: true, contextIsolation: true, mainStatusBeforeInitialization: true, mainStatusAfterInitialization: true, loginValidationReachesMain: true, workspaceMutationReachesMain: true };
  } finally {
    window.destroy();
    await service?.stop();
    for (const method of ['status', 'login', 'register', 'recover', 'logout', 'enable', 'expose-workspace', 'decide']) ipcMain.removeHandler('remote:' + method);
  }
}
