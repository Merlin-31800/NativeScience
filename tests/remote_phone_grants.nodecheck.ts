import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ipcMain, safeStorage } from "electron";
import { RemoteService } from "../src/main/remote/RemoteService";
import { registerRemoteIPC } from "../src/main/remote/registerRemote";
import * as durableFile from "../src/main/session/durableFile";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "mock",
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
  ipcMain: { handle: vi.fn() },
}));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

async function setup() {
  const file = join(tmpdir(), "grant-test-" + randomUUID() + ".enc");
  cleanup.push(() => unlink(file));
  const lookup = vi.fn().mockImplementation(async (method, params) => {
    if (method === "workspace.path" && ["A", "B"].includes(params.id))
      return process.cwd();
    throw new Error("Unavailable");
  });
  const open = async () => {
    const service = new RemoteService(
      "https://unit-test.invalid",
      file,
      {
        call: lookup,
        ensureStarted: async () => {},
        subscribeEvents: () => () => {},
      },
      () => process.cwd(),
      vi.fn(),
    );
    await service.init();
    cleanup.push(() => service.stop());
    return service;
  };
  return { service: await open(), file, open, lookup };
}

it("never upgrades legacy paths or same-directory siblings to a direct write grant", async () => {
  const { service, open, file } = await setup();
  await service.exposeCurrentWorkspace(true);
  await service.exposeCurrentWorkspace(true, "A");
  await service.stop();
  const vault = JSON.parse(
    Buffer.from(await readFile(file, "utf8"), "base64").toString(),
  );
  delete vault.writableWorkspaceIds;
  await writeFile(file, Buffer.from(JSON.stringify(vault)).toString("base64"));
  const restored = await open();
  expect(restored.status().writableWorkspaceIds).toStrictEqual([]);
  await expect(restored.setWorkspaceWriteAccess(true, "B")).rejects.toThrow();
  await expect(
    restored.setWorkspaceWriteAccess(true, process.cwd()),
  ).rejects.toThrow();
  await restored.exposeCurrentWorkspace(true, "B");
  const invalidate = vi.spyOn(restored, "invalidateWorkspaceGrants");
  await restored.setWorkspaceWriteAccess(true, "A");
  await restored.setWorkspaceWriteAccess(true, "A");
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(restored.status().writableWorkspaceIds).toEqual(["A"]);
  restored.status().writableWorkspaceIds!.push("B");
  expect(restored.status().writableWorkspaceIds).toEqual(["A"]);
  await restored.stop();
  expect((await open()).status().writableWorkspaceIds).toEqual(["A"]);
});

it("revokes writes offline without revoking read and clears both when access is removed", async () => {
  const { service, lookup, open } = await setup();
  for (const id of ["A", "B"]) {
    await service.exposeCurrentWorkspace(true, id);
    await service.setWorkspaceWriteAccess(true, id);
  }
  lookup.mockRejectedValue(new Error("offline"));
  const invalidate = vi.spyOn(service, "invalidateWorkspaceGrants");
  await service.setWorkspaceWriteAccess(false, "A");
  expect(service.status()).toMatchObject({
    workspaceIds: ["A", "B"],
    writableWorkspaceIds: ["B"],
  });
  await service.exposeCurrentWorkspace(false, "B");
  expect(invalidate).toHaveBeenCalledTimes(2);
  expect(service.status()).toMatchObject({
    workspaceIds: ["A"],
    writableWorkspaceIds: [],
  });
  await expect(service.setWorkspaceWriteAccess(true, "A")).rejects.toThrow(
    "offline",
  );
  await service.stop();
  const fresh = await open();
  lookup.mockResolvedValue(process.cwd());
  await fresh.exposeCurrentWorkspace(true, "B");
  expect(fresh.status().writableWorkspaceIds).toEqual([]);
});

it("rejects stored path-like IDs and does not resurrect orphan write grants", async () => {
  const { service, open, file } = await setup();
  await service.stop();
  const vault = JSON.parse(
    Buffer.from(await readFile(file, "utf8"), "base64").toString(),
  );
  vault.writableWorkspaceIds = ["A", "B", "B", process.cwd(), null, ""];
  vault.workspaceIds = ["B", process.cwd(), null, ""];
  await writeFile(file, Buffer.from(JSON.stringify(vault)).toString("base64"));
  const restored = await open();
  await restored.exposeCurrentWorkspace(true, "A");
  expect(restored.status().writableWorkspaceIds).toEqual(["B"]);
});

it("does not grant while a save is pending or fails and retries a failed revoke", async () => {
  const { service, open } = await setup();
  await service.exposeCurrentWorkspace(true, "A");
  const fail = vi.spyOn(safeStorage, "isEncryptionAvailable");
  fail.mockReturnValueOnce(false);
  await expect(service.setWorkspaceWriteAccess(true, "A")).rejects.toThrow();
  expect(service.status().writableWorkspaceIds).toEqual([]);
  const original = durableFile.replaceDurably;
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const saving = vi
    .spyOn(durableFile, "replaceDurably")
    .mockImplementationOnce(async (...params) => {
      await gate;
      return original(...params);
    });
  const grant = service.setWorkspaceWriteAccess(true, "A");
  await vi.waitFor(() => expect(saving).toHaveBeenCalled());
  expect(service.status().writableWorkspaceIds).toEqual([]);
  release();
  await grant;
  expect(service.status().writableWorkspaceIds).toEqual(["A"]);
  fail.mockReturnValueOnce(false);
  await expect(service.setWorkspaceWriteAccess(false, "A")).rejects.toThrow();
  expect(service.status().writableWorkspaceIds).toEqual([]);
  await service.setWorkspaceWriteAccess(false, "A");
  await service.stop();
  expect((await open()).status().writableWorkspaceIds).toEqual([]);
});

it("invalidates a pending grant when access is revoked during workspace lookup or persistence", async () => {
  const { service, lookup, open } = await setup();
  await service.exposeCurrentWorkspace(true, "A");
  let resolve!: (path: string) => void;
  lookup.mockClear().mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const inFlight = service.setWorkspaceWriteAccess(true, "A");
  await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
  await service.setWorkspaceWriteAccess(false, "A");
  resolve(process.cwd());
  await expect(inFlight).rejects.toThrow();
  const original = durableFile.replaceDurably;
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const saving = vi
    .spyOn(durableFile, "replaceDurably")
    .mockImplementationOnce(async (...params) => {
      await gate;
      return original(...params);
    });
  const committing = service.setWorkspaceWriteAccess(true, "A");
  await vi.waitFor(() => expect(saving).toHaveBeenCalled());
  const revoked = service.exposeCurrentWorkspace(false, "A");
  release();
  await expect(committing).rejects.toThrow();
  await revoked;
  await service.stop();
  const fresh = await open();
  await fresh.exposeCurrentWorkspace(true, "A");
  expect(fresh.status().writableWorkspaceIds).toEqual([]);
});

it("clears grants on logout", async () => {
  const { service, open } = await setup();
  await service.exposeCurrentWorkspace(true, "A");
  await service.setWorkspaceWriteAccess(true, "A");
  await service.logout();
  expect(service.status()).toMatchObject({
    workspaceIds: [],
    writableWorkspaceIds: [],
  });
  await service.stop();
  expect((await open()).status()).toMatchObject({
    workspaceIds: [],
    writableWorkspaceIds: [],
  });
});

it("requires a strict boolean and an explicit workspace ID at IPC", async () => {
  const { service } = await setup();
  registerRemoteIPC(
    () => service,
    () => undefined,
  );
  const handler = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([name]) => name === "remote:workspace-write")?.[1];
  expect(handler).toBeTypeOf("function");
  const set = vi.spyOn(service, "setWorkspaceWriteAccess");
  const call = async (allow: unknown, id: unknown) =>
    handler!({} as Electron.IpcMainInvokeEvent, allow, id);
  for (const id of [undefined, "", ".", "../", process.cwd(), "a".repeat(201)])
    await expect(call(true, id)).rejects.toThrow();
  await expect(call("true", "A")).rejects.toThrow();
  expect(set).not.toHaveBeenCalled();
  await service.exposeCurrentWorkspace(true, "A");
  await call(true, "A");
  expect(set).toHaveBeenCalledExactlyOnceWith(true, "A");
});
