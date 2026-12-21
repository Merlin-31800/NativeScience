// node node_modules/vitest/vitest.mjs run --config tests/dw001-qa/swarm/styledesk/vitest.config.mjs
import { afterEach, test, expect, vi } from "vitest";
import { join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { ToolRegistry } from "../../../../src/main/agent/tools/ToolRegistry";
import {
  wordTools,
  closeHeadlessSessions,
} from "../../../../src/main/agent/tools/wordTools";
import { docxCreateTool } from "../../../../src/main/agent/tools/docxTools";
import { setDesktopCapabilities } from "../../../../src/main/agent/runtime/desktopCapabilities";
import { DocxStorage } from "../../../../src/main/docx/storage";
import {
  openDocument,
  closeDocument,
  runTool,
} from "../../../../src/main/docx/headless/headlessDocument";
import cases from "./cases.cjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const root = resolve(".tmp/styledesk");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "run-"));
console.log("Style registry and reopen evidence", dir);
afterEach(() => {
  setDesktopCapabilities();
  closeHeadlessSessions();
  vi.unstubAllGlobals();
});

for (const item of cases)
  test(
    item.name + " authorizes, executes, reopens, and rejects stale access",
    async () => {
      const workspace = join(dir, item.name);
      mkdirSync(workspace);
      const seed = join(workspace, "seed.docx");
      const file = join(workspace, "target.docx");
      const trace = [],
        writes = [];
      const network = vi.fn(() => {
        throw Error("network disabled");
      });
      vi.stubGlobal("fetch", network);
      let scope = { workspaceId: "styles", root: workspace };
      const storage = new DocxStorage({
        library: workspace,
        recovery: workspace,
        scope: () => scope,
        owns: () => false,
        pick: async () => null,
        saved: (path, source) => writes.push([path, source]),
      });
      const registry = new ToolRegistry();
      for (const tool of [...wordTools, docxCreateTool])
        registry.registerTool(tool);
      const invoke = (name, args, toolCallId = randomUUID()) =>
        registry.executeTool("docx_" + name, args, {
          sessionId: "styles-session",
          workspaceRoot: workspace,
          toolCallId,
        });
      setDesktopCapabilities({
        isDocsEditorReady: () => false,
        notifyFocusWordDoc: () => {},
        runDocsCommandForPath: (command, path, payload, ctx) => {
          if (
            payload.sessionId !== ctx.sessionId ||
            payload.requestId !== ctx.toolCallId
          )
            throw Error("GRANT_DENIED");
          trace.push(command);
          return storage.tool(command, path, payload);
        },
      });
      const created = await invoke("create", {
        filePath: seed,
        content: "<p>left</p><p><b>middle</b></p><p>right</p>",
      });
      expect(created.error).toBeUndefined();
      const before = await item.seed(readFileSync(seed));
      writeFileSync(file, before, { flag: "wx" });
      writeFileSync(join(workspace, "before.docx"), before, { flag: "wx" });
      trace.length = writes.length = 0;
      const args = { filePath: file, ...item.args };
      const id = randomUUID();
      const t = performance.now();
      const result = await invoke(item.name, args, id);
      const ms = performance.now() - t;
      expect(result.error).toBeUndefined();
      const after = readFileSync(file);
      const verified = await item.verify({
        before,
        after,
        side: "local",
        output: result.output,
      });
      const read = item.name === "list_styles";
      expect(trace).toEqual(
        read ? ["storage.begin"] : ["storage.begin", "storage.commit"],
      );
      expect(writes).toEqual(read ? [] : [[file, "tool"]]);
      if (read)
        expect(verified).toMatchObject({
          countOnly: true,
          catalogVerified: false,
        });
      const doc = await openDocument(after);
      let catalog;
      try {
        const listing = await runTool(doc, "list_styles", {});
        expect(listing.isError).toBeFalsy();
        catalog = listing.output;
        const detail = await cases
          .find((c) => c.name === "list_styles")
          .verify({
            before: after,
            after: readFileSync(file),
            side: "local",
            output: catalog,
          });
        expect(detail.catalogVerified).toBe(true);
        if (!read) {
          expect(doc.parsed.styles.get("QA")).toMatchObject({
            basedOn: "QAParent",
            display: { sizeHalfPoints: 28, color: "683FA0", font: "黑体" },
          });
        }
      } finally {
        closeDocument(doc);
      }
      const firstTrace = trace.slice();
      scope = { workspaceId: "other", root: join(workspace, "outside") };
      const denied = await invoke(item.name, args);
      expect(denied.isError).toBe(true);
      expect(denied.error).toMatch(/GRANT_DENIED/);
      if (read) {
        const reused = await invoke(item.name, args, id);
        expect(reused.error).toMatch(/GRANT_DENIED/);
      }
      expect(readFileSync(file)).toEqual(after);
      expect(writes.length).toBe(read ? 0 : 1);
      expect(network).not.toHaveBeenCalled();
      writeFileSync(
        join(workspace, "report.json"),
        JSON.stringify(
          {
            scope:
              "Local closed registry and in-process editor reopen. No UI or model.",
            before: sha(before),
            after: sha(after),
            ms,
            firstTrace,
            output: result.output,
            verified,
            reopenedCatalog: catalog,
            denied: denied.error,
          },
          null,
          2,
        ),
      );
    },
  );
