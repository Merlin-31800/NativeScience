// Reuse one invocation ID, checking physical writes and thread identity independently.
import { it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { ToolRegistry } from "../../../../src/main/agent/tools/ToolRegistry";
import {
  wordTools,
  closeHeadlessSessions,
} from "../../../../src/main/agent/tools/wordTools";
import { docxCreateTool } from "../../../../src/main/agent/tools/docxTools";
import { DocxStorage } from "../../../../src/main/docx/storage";
import { setDesktopCapabilities } from "../../../../src/main/agent/runtime/desktopCapabilities";

it("repeated and conflicting write IDs do not duplicate threads or write again", async () => {
  const root = resolve(".tmp/commentui");
  mkdirSync(root, { recursive: true });
  const base = mkdtempSync(join(root, "disk-"));
  console.log(base);
  const filePath = join(base, "threads.docx");
  const registry = new ToolRegistry();
  const writes = [],
    events = [],
    rows = [];
  const network = vi.fn(() => {
    throw Error("Unexpected network");
  });
  const storage = new DocxStorage({
    library: base,
    recovery: base,
    scope: () => ({ workspaceId: "test", root: base }),
    owns: () => false,
    pick: async () => null,
    saved: (file) => writes.push(file),
  });
  const call = async (key, args, id) => {
    const tool = "docx_" + key;
    const t = performance.now();
    const result = await registry.executeTool(
      tool,
      { filePath, ...args },
      { workspaceRoot: base, sessionId: "test", toolCallId: id },
    );
    const ms = performance.now() - t;
    const bytes = readFileSync(filePath);
    rows.push({
      tool,
      id,
      args,
      result,
      ms,
      writes: writes.length,
      storage: events.length,
      sha: createHash("sha256").update(bytes).digest("hex"),
    });
    return result;
  };
  const verify = async (key, args, id) => {
    const start = writes.length;
    const first = await call(key, args, id);
    expect(first.error).toBeUndefined();
    expect(first.isError).toBeFalsy();
    expect(writes).toHaveLength(start + 1);
    const n = events.length;
    const original = readFileSync(filePath);
    const second = await call(key, args, id);
    expect(second.isError).toBeFalsy();
    expect(second.output).toEqual(first.output);
    expect(events).toHaveLength(n);
    expect(writes).toHaveLength(start + 1);
    expect(readFileSync(filePath).equals(original)).toBe(true);
  };
  const list = async (zip, path, tag) => {
    const xml = await zip.file("word/" + path + ".xml").async("string");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    return Array.from(doc.getElementsByTagName(tag));
  };
  try {
    vi.stubGlobal("fetch", network);
    for (const tool of [...wordTools, docxCreateTool])
      registry.registerTool(tool);
    setDesktopCapabilities({
      isDocsEditorReady: () => false,
      notifyFocusWordDoc: () => {},
      runDocsCommandForPath: async (cmd, file, payload, ctx) => {
        if (
          ctx.sessionId !== payload.sessionId ||
          ctx.toolCallId !== payload.requestId ||
          file !== filePath
        )
          throw Error("GRANT_DENIED");
        events.push(cmd);
        return storage.tool(cmd, file, payload);
      },
    });
    const created = await call(
      "create",
      { content: "<p>Left</p><p>Twin</p><p>Right</p>" },
      "create",
    );
    expect(created.error).toBeUndefined();
    await verify(
      "add_comment",
      { blockIndex: 1, text: "Twin", comment: "Original" },
      "add",
    );
    const first = await JSZip.loadAsync(readFileSync(filePath), {
      checkCRC32: true,
    });
    const [root] = await list(first, "comments", "w:comment");
    expect(root.textContent).toBe("Original");
    const parentId = root.getAttribute("w:id");
    await verify("reply_comment", { parentId, text: "Follow up" }, "reply");
    const n = events.length,
      count = writes.length,
      original = readFileSync(filePath);
    const conflict = await call(
      "reply_comment",
      { parentId, text: "Conflicting" },
      "reply",
    );
    expect(conflict.isError).toBe(true);
    expect(conflict.error).toMatch(/IDEMPOTENCY_MISMATCH/);
    expect(events).toHaveLength(n);
    expect(writes).toHaveLength(count);
    expect(readFileSync(filePath).equals(original)).toBe(true);
    await verify("resolve_comment", { id: parentId }, "resolve");
    const final = await JSZip.loadAsync(readFileSync(filePath), {
      checkCRC32: true,
    });
    const threads = await list(final, "comments", "w:comment");
    expect(threads.map((c) => c.textContent)).toEqual([
      "Original",
      "Follow up",
    ]);
    const ids = threads.map((c) => c.getAttribute("w:id"));
    expect(ids[0]).toEqual(parentId);
    expect(ids[1]).not.toEqual(parentId);
    for (const tag of [
      "commentRangeStart",
      "commentRangeEnd",
      "commentReference",
    ]) {
      expect(
        (await list(final, "document", "w:" + tag))
          .map((n) => n.getAttribute("w:id"))
          .sort(),
      ).toEqual([...ids].sort());
    }
    const states = await list(final, "commentsExtended", "w15:commentEx");
    expect(states).toHaveLength(2);
    expect(states.map((x) => x.getAttribute("w15:done"))).toEqual(["1", "1"]);
    expect(states[0].getAttribute("w15:paraId")).toBeTruthy();
    expect(states[1].getAttribute("w15:paraIdParent")).toEqual(
      states[0].getAttribute("w15:paraId"),
    );
    expect(network).not.toHaveBeenCalled();
  } finally {
    setDesktopCapabilities();
    closeHeadlessSessions();
    vi.unstubAllGlobals();
    writeFileSync(
      join(base, "report.json"),
      JSON.stringify({ events, writes, rows }, null, 2),
    );
  }
});
