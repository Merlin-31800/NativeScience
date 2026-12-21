// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PhoneAttachments,
  type PhoneAttachmentsHandle,
  type PhoneAttachmentsProps,
} from "../apps/mobile/src/PhoneAttachments";
import type {
  UploadChunk,
  UploadedAttachment,
} from "../src/shared/remoteUpload";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
const mocks = vi.hoisted(() => ({
  platform: "web",
  picker: vi.fn(),
  read: vi.fn(),
  close: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => ({
  ...rn,
  Platform: {
    get OS() {
      return mocks.platform;
    },
  },
}));
vi.mock("../apps/mobile/src/Glass", () => ({ Icon: () => null }));
vi.mock("../apps/mobile/src/Typography", () => ({ Text: rn.Text }));
vi.mock("../apps/mobile/src/GlassModal", () => ({
  GlassModal: ({ children, onClose, testID }: any) =>
    h("div", { "data-testid": testID }, children(onClose)),
}));
vi.mock("../apps/mobile/node_modules/expo-crypto/build/Crypto.js", () => ({
  randomUUID: () => crypto.randomUUID(),
}));
vi.mock(
  "../apps/mobile/node_modules/expo-document-picker/build/index.js",
  () => ({
    getDocumentAsync: mocks.picker,
  }),
);
vi.mock("../apps/mobile/node_modules/expo-file-system/src/index.ts", () => ({
  Paths: { cache: { uri: "file:///app/cache/" } },
  File: class {
    size = 3;
    exists = true;
    constructor(readonly uri: string) {}
    delete() {
      mocks.remove(this.uri);
    }
    open() {
      return { readBytes: mocks.read, close: mocks.close };
    }
  },
}));

const load = createRequire(resolve("apps/mobile/package.json"));
const {
  act,
  createElement: h,
  createRef,
  useState,
} = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
const ref = createRef<PhoneAttachmentsHandle>();
const chunk = 192 * 1024;
const id = "dfd7d26f-4f4a-47d4-be41-fb19f3d9b74e";
const existing: UploadedAttachment = {
  id,
  name: "notes.md",
  size: 9,
  sha256: "a".repeat(64),
  relativePath: "Mobile uploads/" + id + "/notes.md",
};
const request = vi.fn();
const onBusy = vi.fn();
const onChange = vi.fn();
const remote = { request } as PhoneAttachmentsProps["remote"];
let root: ReturnType<typeof createRoot>;
function Harness(props: Partial<PhoneAttachmentsProps>) {
  const [items, setItems] = useState<UploadedAttachment[]>(props.items ?? []);
  return h(PhoneAttachments, {
    ref,
    workspaceId: "w",
    sessionId: "s",
    remote,
    onBusy,
    ...props,
    items,
    onChange(next: UploadedAttachment[]) {
      onChange(next);
      setItems(next);
    },
  });
}
function render(props: Partial<PhoneAttachmentsProps> = {}) {
  return act(async () => root.render(h(Harness, props)));
}
const find = (name: string) =>
  document.querySelector<HTMLElement>(
    '[data-testid="attachment-' + name + '"]',
  );
const press = (name: string) => act(async () => find(name)!.click());
const pick = () =>
  act(async () => {
    ref.current!.pick();
  });
function file(name: string, bytes = new Uint8Array([1, 2, 3])) {
  return {
    name,
    size: bytes.length,
    file: {
      size: bytes.length,
      slice: vi.fn((start: number, end: number) => ({
        arrayBuffer: () => Promise.resolve(bytes.slice(start, end).buffer),
      })),
    },
  };
}
function ack({ method, params }: { method: string; params: UploadChunk }) {
  if (method === "attachment.cancel") return Promise.resolve({});
  const { name, size, uploadId: id, offset, data } = params;
  const received = offset + Buffer.from(data, "base64").length;
  return Promise.resolve({
    received,
    ...(received === size && {
      attachment: {
        name,
        size,
        id,
        sha256: "b".repeat(64),
        relativePath: "Mobile uploads/" + id + "/" + name,
      },
    }),
  });
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.platform = "web";
  vi.resetAllMocks();
  request.mockImplementation(ack);
  mocks.picker.mockResolvedValue({
    canceled: false,
    assets: [file("data.csv")],
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("shows no empty row and only reads or uploads selected bytes after confirmation", async () => {
  await render();
  expect(document.body.firstElementChild?.childElementCount).toBe(0);
  const bytes = new Uint8Array(chunk + 2).fill(235);
  const csv = file("数据.csv", bytes);
  mocks.picker.mockResolvedValue({
    canceled: false,
    assets: [csv, file("source.pdf")],
  });
  await pick();
  expect(mocks.picker).toHaveBeenCalledWith(
    expect.objectContaining({
      multiple: true,
      base64: false,
      copyToCacheDirectory: true,
    }),
  );
  expect(csv.file.slice).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(find("confirm-sheet")?.textContent).toContain("Mobile uploads");
  expect(find("confirm-sheet")?.textContent).toContain("不会删除");
  await act(async () => {
    find("confirm")!.click();
    find("confirm")!.click();
  });
  expect(request).toHaveBeenCalledTimes(3);
  const [first, tail, last] = request.mock.calls.map(([req]) => req);
  expect(first).toMatchObject({
    method: "attachment.upload",
    params: {
      sessionId: "s",
      workspaceId: "w",
      offset: 0,
      name: "数据.csv",
      size: bytes.length,
    },
  });
  expect(first.params.data).toBe(
    Buffer.from(bytes.slice(0, chunk)).toString("base64"),
  );
  expect(tail.params).toMatchObject({
    uploadId: first.params.uploadId,
    offset: chunk,
    data: "6+s=",
  });
  expect(last.params.uploadId).not.toBe(first.params.uploadId);
  expect(find("draft-0")?.textContent).toContain("数据.csv");
  expect(find("draft-1")?.textContent).toContain("source.pdf");
  expect(find("confirm-sheet")).toBeNull();
  expect(onBusy.mock.calls).toEqual([[true], [false]]);
  await press("remove-0");
  expect(find("draft-0")?.textContent).toContain("source.pdf");
  expect(request).toHaveBeenCalledTimes(3);
});
it("preserves successes, retries the remaining file under the same ID after a lost reply", async () => {
  await render({ items: [existing] });
  mocks.picker.mockResolvedValue({
    canceled: false,
    assets: [file("a.txt"), file("b.txt")],
  });
  request
    .mockImplementationOnce(ack)
    .mockRejectedValueOnce(new Error("offline"));
  await pick();
  await press("confirm");
  expect(find("error")).toBeTruthy();
  expect(find("draft-1")?.textContent).toContain("a.txt");
  await press("retry");
  expect(request.mock.calls.map(([r]) => r.params.name)).toEqual([
    "a.txt",
    "b.txt",
    "b.txt",
  ]);
  expect(request.mock.calls[2][0]).toEqual(request.mock.calls[1][0]);
  expect(find("draft-2")?.textContent).toContain("b.txt");
});
it.each([
  { name: "../unsafe.pdf", size: 4 },
  { name: "malware.exe", size: 20 },
  { name: "zero.txt", size: 0 },
  { name: "huge.pdf", size: 20 * 1024 * 1024 + 1 },
])("rejects $name before upload", async (asset) => {
  await render();
  mocks.picker.mockResolvedValue({ canceled: false, assets: [asset] });
  await pick();
  expect(find("error")).toBeTruthy();
  expect(find("confirm")).toBeNull();
  await press("cancel");
  expect(request).not.toHaveBeenCalled();
});
it("counts existing attachments against the limit and allows cancelling the picker", async () => {
  await render({ items: [existing] });
  mocks.picker
    .mockResolvedValueOnce({ canceled: true, assets: null })
    .mockResolvedValueOnce({
      canceled: false,
      assets: Array(5).fill(file("x.pdf")),
    });
  await pick();
  expect(find("confirm-sheet")).toBeNull();
  await pick();
  expect(find("error")?.textContent).toContain("5");
  expect(find("confirm")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
it("allows dropping a file before confirming, and preserves a denied selection for retry", async () => {
  await render({ disabled: true });
  await pick();
  expect(mocks.picker).not.toHaveBeenCalled();
  await render();
  mocks.picker.mockResolvedValue({
    canceled: false,
    assets: [file("a.txt"), file("b.txt")],
  });
  request.mockRejectedValueOnce({ code: "FORBIDDEN" });
  await pick();
  await press("drop-0");
  await press("confirm");
  expect(request.mock.calls[0][0].params.name).toBe("b.txt");
  expect(find("error")?.textContent).toContain("权限");
  expect(onChange).not.toHaveBeenCalled();
  await press("retry");
  expect(find("draft-0")?.textContent).toContain("b.txt");
});
it.each(["cancel", "offline", "switch"])(
  "stops on %s without leaking a late reply into a draft",
  async (action) => {
    let resume!: () => void;
    request.mockImplementationOnce(async (req) => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return ack(req);
    });
    mocks.picker.mockResolvedValue({
      canceled: false,
      assets: [file("one.txt"), file("two.md")],
    });
    await render();
    await pick();
    await press("confirm");
    expect(find("progress")).toBeTruthy();
    if (action === "cancel") await press("cancel");
    if (action === "offline") await render({ online: false });
    if (action === "switch") await render({ sessionId: "other" });
    if (action !== "offline")
      expect(request.mock.calls[1]?.[0]).toEqual({
        method: "attachment.cancel",
        params: {
          workspaceId: "w",
          sessionId: "s",
          uploadId: request.mock.calls[0][0].params.uploadId,
        },
      });
    await act(async () => resume());
    expect(request).toHaveBeenCalledTimes(action === "offline" ? 1 : 2);
    expect(onChange).not.toHaveBeenCalled();
    expect(onBusy).toHaveBeenLastCalledWith(false);
    if (action === "offline") {
      expect(find("error")?.textContent).toContain("连接");
      await render();
      await press("retry");
      expect(find("draft-1")).toBeTruthy();
    } else expect(find("confirm-sheet")).toBeNull();
  },
);
it("keeps the native picker handle stable while the tools sheet closes, with up-to-date permission checks", async () => {
  await render();
  const opener = ref.current!;
  await render({ disabled: true });
  expect(ref.current).toBe(opener);
  await act(async () => {
    opener.pick();
  });
  expect(mocks.picker).not.toHaveBeenCalled();
  await render();
  expect(ref.current).toBe(opener);
  await act(async () => {
    opener.pick();
  });
  expect(find("confirm-sheet")).toBeTruthy();
  await render({ sessionId: "other" });
  expect(ref.current).not.toBe(opener);
});
it("ignores stale picker results on session changes", async () => {
  let resume!: () => void;
  mocks.picker.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
    return { canceled: false, assets: [file("private.pdf")] };
  });
  await render();
  await pick();
  await render({ sessionId: "other" });
  await act(async () => resume());
  expect(find("confirm-sheet")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
it("preserves a system picker result while returning from the background, but waits for reconnect", async () => {
  let resume!: () => void;
  mocks.picker.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
    return { canceled: false, assets: [file("android.pdf")] };
  });
  await render();
  await pick();
  await render({ online: false, disabled: true });
  await act(async () => resume());
  expect(find("selection-0")?.textContent).toContain("android.pdf");
  expect(find("error")?.textContent).toContain("连接");
  await press("confirm");
  expect(request).not.toHaveBeenCalled();
  await render();
  await press("confirm");
  expect(find("draft-0")?.textContent).toContain("android.pdf");
});
it("accepts the maximum size and resumes at a previously acknowledged chunk boundary", async () => {
  const size = 20 * 1024 * 1024;
  const tail = Math.floor(size / chunk) * chunk;
  const input = {
    name: "large.pdf",
    file: {
      size,
      slice: vi.fn((offset: number, end: number) => ({
        arrayBuffer: async () => new Uint8Array(end - offset).buffer,
      })),
    },
  };
  mocks.picker.mockResolvedValue({ canceled: false, assets: [input] });
  request
    .mockRejectedValueOnce({ code: "WORKSPACE_BUSY" })
    .mockResolvedValueOnce({ received: tail });
  await render();
  await pick();
  await press("confirm");
  expect(find("error")?.textContent).toContain("繁忙");
  await press("retry");
  expect(input.file.slice.mock.calls).toEqual([
    [0, chunk],
    [0, chunk],
    [tail, size],
  ]);
  expect(find("draft-0")?.textContent).toContain("large.pdf");
});
it("rejects a changed native file rather than uploading only the prefix reported by a provider", async () => {
  mocks.picker.mockResolvedValue({
    canceled: false,
    assets: [{ name: "changed.md", uri: "file:///cache/changed.md", size: 2 }],
  });
  mocks.read.mockReturnValueOnce(new Uint8Array([1, 2]));
  await render();
  await pick();
  await press("confirm");
  expect(find("error")?.textContent).toContain("读取");
  expect(request).not.toHaveBeenCalled();
});
it.each([
  { received: 0 },
  { received: 3 },
  { received: 3, attachment: existing },
])("refuses invalid progress or unrelated final receipts %o", async (reply) => {
  await render();
  request.mockResolvedValueOnce(reply);
  await pick();
  await press("confirm");
  expect(find("error")).toBeTruthy();
  expect(onChange).not.toHaveBeenCalled();
});
it("closes native handles when a cache file disappears or is truncated", async () => {
  mocks.picker.mockResolvedValue({
    canceled: false,
    assets: [{ name: "a.txt", uri: "file:///cache/doc.txt" }],
  });
  mocks.read.mockReturnValueOnce(new Uint8Array([1]));
  await render();
  await pick();
  await press("confirm");
  expect(mocks.read).toHaveBeenCalledWith(3);
  expect(mocks.close).toHaveBeenCalledTimes(1);
  expect(find("error")).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});

const pickerPath = "file:///app/cache/DocumentPicker/";
const copy = (name = "notes.txt") => ({
  name,
  uri: pickerPath + crypto.randomUUID() + "." + name.split(".").pop(),
  size: 3,
});
function nativeSelection(...assets: ReturnType<typeof copy>[]) {
  mocks.platform = "android";
  mocks.picker.mockResolvedValue({ canceled: false, assets });
  mocks.read.mockReturnValue(new Uint8Array([1, 2, 3]));
}
it("releases each accepted cache copy once, keeping failed files readable until retry", async () => {
  const first = copy("a.txt"),
    second = copy("b.md");
  second.uri = pickerPath + id.toUpperCase() + ".md";
  nativeSelection(first, second);
  mocks.platform = "ios";
  request
    .mockImplementationOnce(ack)
    .mockRejectedValueOnce(new Error("offline"));
  await render();
  await pick();
  expect(mocks.remove).not.toHaveBeenCalled();
  await press("confirm");
  expect(mocks.remove.mock.calls).toEqual([[first.uri]]);
  await render({ online: false });
  await render();
  expect(mocks.remove.mock.calls).toEqual([[first.uri]]);
  await press("retry");
  await press("remove-1");
  await render({ workspaceId: "other" });
  expect(mocks.remove.mock.calls).toEqual([[first.uri], [second.uri]]);
  expect(request.mock.calls.map(([r]) => r.method)).toEqual(
    Array(3).fill("attachment.upload"),
  );
});
it.each(["remove", "cancel", "switch", "unmount"])(
  "discards cached files and cancels only the failed transfer on %s",
  async (action) => {
    const first = copy("a.txt"),
      second = copy("b.md");
    nativeSelection(first, second);
    request
      .mockRejectedValueOnce(new Error("busy"))
      .mockRejectedValueOnce(new Error("offline"));
    await render();
    await pick();
    await press("confirm");
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    if (action === "remove") {
      await press("drop-0");
      expect(mocks.remove.mock.calls).toEqual([[first.uri]]);
      await press("cancel");
    } else if (action === "switch") await render({ workspaceId: "other" });
    else if (action === "unmount") await act(async () => root.render(null));
    else await press("cancel");
    expect(mocks.remove.mock.calls).toEqual([[first.uri], [second.uri]]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toEqual({
      method: "attachment.cancel",
      params: {
        workspaceId: "w",
        sessionId: "s",
        uploadId: request.mock.calls[0][0].params.uploadId,
      },
    });
  },
);
it("removes discarded local copies before any file is transmitted", async () => {
  const a = copy(),
    b = copy(),
    c = copy();
  nativeSelection(a, b, c);
  await render();
  await pick();
  await press("drop-1");
  expect(mocks.remove.mock.calls).toEqual([[b.uri]]);
  await press("cancel");
  expect(mocks.remove.mock.calls).toEqual([[b.uri], [a.uri], [c.uri]]);
  expect(request).not.toHaveBeenCalled();
});
it.each(["cancel", "drop-0"])(
  "prevents a stale confirmation during the %s dismissal animation",
  async (action) => {
    nativeSelection(copy());
    await render();
    await pick();
    await act(async () => {
      find(action)!.click();
      find("confirm")!.click();
    });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  },
);
it.each(["size", "count", "unsupported"])(
  "releases the entire selection rejected for %s",
  async (reason) => {
    const files = [
      copy(),
      copy(reason === "unsupported" ? "bad.exe" : "data.pdf"),
      copy(),
    ];
    if (reason === "count") files.push(copy(), copy(), copy());
    if (reason === "size") files[1].size = 20 * 1024 * 1024 + 1;
    nativeSelection(...files);
    await render();
    await pick();
    expect(find("error")).toBeTruthy();
    expect(mocks.remove.mock.calls).toEqual(files.map((f) => [f.uri]));
    expect(request).not.toHaveBeenCalled();
  },
);
it("cleans a late native picker result even after changing workspaces", async () => {
  const asset = copy();
  nativeSelection(asset);
  let resume!: () => void;
  mocks.picker.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
    return { canceled: false, assets: [asset] };
  });
  await render();
  await pick();
  await render({ workspaceId: "other" });
  await act(async () => resume());
  expect(mocks.remove.mock.calls).toEqual([[asset.uri]]);
  expect(request).not.toHaveBeenCalled();
});
it("never deletes originals, URI aliases, unrecognized names or web assets", async () => {
  const leaf = id + ".txt";
  const uris = [
    "file:///app/documents/DocumentPicker/" + leaf,
    "file:///app/cache2/DocumentPicker/" + leaf,
    "content://provider/DocumentPicker/" + leaf,
    pickerPath + "../" + leaf,
    pickerPath + "nested/" + leaf,
    pickerPath + "same.txt",
    pickerPath + id + ".md",
    pickerPath + id + ".txt%2f..%2foriginal.txt",
    pickerPath + id + ".txt?original",
  ];
  await render();
  for (const uri of uris) {
    nativeSelection({ name: "source.txt", uri, size: 3 });
    await pick();
    await press("cancel");
  }
  mocks.platform = "web";
  mocks.picker.mockResolvedValue({
    canceled: false,
    assets: [{ ...file("x.txt"), uri: pickerPath + leaf }],
  });
  await pick();
  await press("cancel");
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
it("handles missing cache files without masking an acknowledged upload", async () => {
  nativeSelection(copy());
  mocks.remove.mockImplementationOnce(() => {
    throw new Error("ENOENT");
  });
  await render();
  await pick();
  await press("confirm");
  expect(mocks.remove).toHaveBeenCalledTimes(1);
  expect(find("draft-0")).toBeTruthy();
  expect(find("error")).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});
