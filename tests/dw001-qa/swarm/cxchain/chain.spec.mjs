// Explicit opt-in, synthetic prompt only. Test the real query → approval → Word write → model response.
import { it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { createProvider } from "../../../../src/main/agent/providers/ProviderFactory";
import { ToolRegistry } from "../../../../src/main/agent/tools/ToolRegistry";
import { query } from "../../../../src/agent/core/query";
import { PermissionEngine } from "../../../../src/main/agent/permissions/PermissionEngine";
import {
  wordTools,
  closeHeadlessSessions,
} from "../../../../src/main/agent/tools/wordTools";
import { setDesktopCapabilities } from "../../../../src/main/agent/runtime/desktopCapabilities";
import { DocxStorage } from "../../../../src/main/docx/storage";
import {
  openDocument,
  closeDocument,
} from "../../../../src/main/docx/headless/headlessDocument";
import {
  listCodexModels,
  shutdownCodexAppServers,
} from "../../../../src/packages/ai-provider/codex-app-server";
import { makeCodexProvider } from "../../../../src/shared/modelSettings";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const seed = () => readFileSync(resolve(".tmp/blackbox/run-f7KG3g/seed.docx"));
it.skipIf(process.env.DW_CODEX_WORD !== "1").each([false, true])(
  "real Codex Word change with explicit ask, allow=%s",
  async (approved) => {
    const bytes = seed();
    expect(sha(bytes)).toBe(
      "8cc8772abde294a348ebf99a92158bdac763d6f015de46d375da3f86e2f01e58",
    );
    mkdirSync(".tmp/cxchain", { recursive: true });
    const root = mkdtempSync(resolve(".tmp/cxchain/run-")),
      file = join(root, "size.docx");
    console.log("Evidence", root);
    writeFileSync(file, bytes, { flag: "wx" });
    const sessionId = randomUUID(),
      storage = new DocxStorage({
        library: root,
        recovery: root,
        scope: () => ({ workspaceId: "qa", root }),
        owns: () => false,
        pick: async () => null,
        saved: () => {},
      });
    const name = "docx_insert_content";
    const toolRegistry = new ToolRegistry(),
      requests = [],
      trace = [];
    toolRegistry.registerTool(wordTools.find((t) => t.name === name));
    const permissionEngine = new PermissionEngine({
      rules: [{ source: "session", ruleStr: name, behavior: "ask" }],
    });
    permissionEngine.setWorkspaceRoot(root);
    expect(
      permissionEngine.evaluate(name, { filePath: file }, "ask")
        .requiresApproval,
    ).toBe(true);
    setDesktopCapabilities({
      isDocsEditorReady: () => false,
      notifyFocusWordDoc: () => {},
      runDocsCommandForPath: (cmd, f, p, ctx) => {
        if (
          !approved ||
          requests.length !== 1 ||
          resolve(f) !== file ||
          ctx.sessionId !== sessionId ||
          p.sessionId !== sessionId ||
          ctx.toolCallId !== p.requestId ||
          p.requestId !== requests[0].toolCallId
        )
          throw Error("GRANT_DENIED");
        return storage.tool(cmd, f, p);
      },
    });
    try {
      const { defaultModel: model, models } = await listCodexModels();
      expect(models).toContain(model);
      const provider = createProvider({
        providers: [
          {
            ...makeCodexProvider(),
            enabled: true,
            models: [{ id: model, name: model, enabled: true }],
          },
        ],
        activeModelId: model,
        activeProviderId: "codex",
      });
      const begin = performance.now();
      for await (const e of query({
        messages: [
          {
            role: "system",
            content:
              "You edit a synthetic document via the listed Word tool. After any tool result, do not call tools again. Reply in Chinese.",
          },
          {
            role: "user",
            content:
              "请只调用一次 docx_insert_content，在 size.docx 第一段后插入一段“综合校对通过”。传 filePath 为 size.docx，afterBlockIndex 为 0，html 为 <p>综合校对通过</p>，仅以上三个参数。工具返回后，根据真实结果，若拒绝只回复“未写入”，若成功只回复“已写入”。",
          },
        ],
        provider,
        toolRegistry,
        workspaceRoot: root,
        sessionId,
        maxTurns: 3,
        permissionMode: "ask",
        permissionEngine,
        onApprovalRequired: async (req) => {
          requests.push(req);
          const a = req.arguments;
          return (
            approved &&
            requests.length === 1 &&
            req.toolName === name &&
            resolve(root, a.filePath) === file &&
            a.afterBlockIndex === 0 &&
            a.html === "<p>综合校对通过</p>"
          );
        },
      })) {
        trace.push({
          type: e.type,
          delta: e.delta,
          ms: Math.round(performance.now() - begin),
          ok: e.result ? !e.result.isError : undefined,
          error: e.type === "error" ? e.message : undefined,
        });
      }
      const after = readFileSync(file),
        doc = await openDocument(after);
      const paragraphs = [];
      try {
        doc.editor.state.doc.forEach((n) => paragraphs.push(n.textContent));
      } finally {
        closeDocument(doc);
      }
      const summary = {
        model,
        approved,
        approvals: requests.length,
        before: sha(bytes),
        after: sha(after),
        paragraphs,
        trace,
      };
      writeFileSync(
        join(root, "result.json"),
        JSON.stringify(summary, null, 2),
      );
      console.log(
        model,
        approved,
        requests.length,
        paragraphs,
        trace.filter((e) => e.type === "message_delta").length,
        trace.at(-1)?.ms,
      );
      expect(requests.length).toBe(1);
      expect(sha(seed())).toBe(sha(bytes));
      expect(sha(after) !== sha(bytes)).toBe(approved);
      expect(paragraphs).toEqual(
        approved
          ? ["left", "综合校对通过", "middle", "right"]
          : ["left", "middle", "right"],
      );
      expect(trace.filter((e) => e.type === "tool_call_complete").length).toBe(
        1,
      );
      expect(trace.map((e) => e.delta || "").join("")).toContain(
        approved ? "已写入" : "未写入",
      );
    } finally {
      closeHeadlessSessions();
      setDesktopCapabilities();
      shutdownCodexAppServers();
    }
  },
);
