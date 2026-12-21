// Reuse one invocation ID, checking physical writes and thread identity independently.
import { it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

import { ToolRegistry } from "../../../../src/main/agent/tools/ToolRegistry";
import {
  wordTools,
  closeHeadlessSessions,
} from "../../../../src/main/agent/tools/wordTools";
import { docxCreateTool } from "../../../../src/main/agent/tools/docxTools";
import { DocxStorage } from "../../../../src/main/docx/storage";
import { setDesktopCapabilities } from "../../../../src/main/agent/runtime/desktopCapabilities";

import cases from "./cases.cjs";
it.each(cases)("$name independent comments", async (scenario) => {
  const root = resolve(".tmp/commentdesk");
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
      { content: "<p>left</p><p><b>middle</b></p><p>right</p>" },
      "create",
    );
    expect(created.error).toBeUndefined();
    const before = await scenario.seed(readFileSync(filePath));
    writeFileSync(filePath, before);
    writeFileSync(join(base, "seed.docx"), before);
    writes.length = events.length = 0;
    if (scenario.name === "add_comment") {
      // The repeated word is intentional. Coercing an invalid index to zero silently annotates the wrong occurrence.
      for (const [i, malformed] of [
        { blockIndex: null },
        { blockIndex: false },
        { blockIndex: "" },
        { occurrence: true },
      ].entries()) {
        const invalid = await call(
          "add_comment",
          { ...scenario.args, ...malformed },
          "bad-anchor-" + i,
        );
        expect(invalid.isError).toBe(true);
        expect(invalid.error).toMatch(/INVALID_INPUT/);
        expect(writes).toHaveLength(0);
        expect(readFileSync(filePath).equals(before)).toBe(true);
      }
    }
    if (scenario.name === "delete_comment") {
      for (const args of [{ id: "99" }, { id: "2" }]) {
        const invalid = await call("delete_comment", args, "reject-" + args.id);
        expect(invalid.isError).toBe(true);
        expect(invalid.error).toMatch(/INVALID_INPUT/);
        expect(writes).toHaveLength(0);
        expect(readFileSync(filePath).equals(before)).toBe(true);
      }
    }
    const result = await call(scenario.name, scenario.args, "action");
    expect(result.error).toBeUndefined();
    expect(result.isError).toBeFalsy();
    const after = readFileSync(filePath);
    const read = scenario.name === "read_comments";
    expect(writes).toHaveLength(read ? 0 : 1);
    const checked = await scenario.verify({
      before,
      after,
      output: result.output,
      side: "local",
    });
    if (read) expect(checked.scope).toBe("counts-only");
    const count = events.length;
    const replay = await call(scenario.name, scenario.args, "action");
    if (read) expect(replay.error).toMatch(/GRANT_DENIED/);
    else expect(replay.output).toEqual(result.output);
    expect(readFileSync(filePath).equals(after)).toBe(true);
    expect(events).toHaveLength(count);
    expect(writes).toHaveLength(read ? 0 : 1);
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
