// Closed-file black box: no renderer, provider, user profile or test-provided tool results.
// Wall time measures one real registry invocation through the storage receipt (no ZIP oracle).
import { it, expect, afterAll, beforeAll, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { ToolRegistry } from "../../../../src/main/agent/tools/ToolRegistry";
import {
  wordTools,
  closeHeadlessSessions,
} from "../../../../src/main/agent/tools/wordTools";
import { docxCreateTool } from "../../../../src/main/agent/tools/docxTools";
import {
  docxImageSearchTool,
  docxGenerateImageTool,
  createDocxWriteDocumentTool,
} from "../../../../src/main/agent/tools/wordCloudTools";
import { DocxStorage } from "../../../../src/main/docx/storage";
import { setDesktopCapabilities } from "../../../../src/main/agent/runtime/desktopCapabilities";

const root = resolve(".tmp/trycases");
mkdirSync(root, { recursive: true });
const base = mkdtempSync(join(root, "run-")),
  seed = join(base, "seed.docx");
const registry = new ToolRegistry(),
  calls = [],
  receipts = [],
  focus = [],
  rows = [];
const network = vi.fn(() => {
  throw Error("network unavailable");
});
const storage = new DocxStorage({
  library: base,
  recovery: base,
  scope: () => ({ workspaceId: "fixture", root: base }),
  owns: () => false,
  pick: async () => null,
  saved: (p, source) => receipts.push([p, source]),
});
const tools = [
  ...wordTools,
  docxCreateTool,
  docxImageSearchTool,
  docxGenerateImageTool,
  createDocxWriteDocumentTool({ getProvider: () => null }),
];
const sha = (b) => createHash("sha256").update(b).digest("hex");
const content = "<p>left</p><p><b>middle</b></p><p>right</p>";
beforeAll(async () => {
  vi.stubGlobal("fetch", network);
  tools.forEach((t) => registry.registerTool(t));
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: (file) => focus.push(file),
    runDocsCommandForPath: async (cmd, file, payload, ctx) => {
      if (
        ctx.sessionId !== payload.sessionId ||
        ctx.toolCallId !== payload.requestId
      )
        throw Error("GRANT_DENIED");
      calls.push(cmd + (cmd === "storage.begin" ? ":" + payload.mode : ""));
      return storage.tool(cmd, file, payload);
    },
  });

  const created = await registry.executeTool(
    "docx_create",
    { filePath: seed, content },
    { workspaceRoot: base, sessionId: "fixture", toolCallId: randomUUID() },
  );
  expect(created.error).toBeUndefined();
});
import { createRequire } from "node:module";
const loadCase = createRequire(import.meta.url);
const tests = [
  "docinsert",
  "docreplace",
  "notedesk",
  "revisedesk",
  "boxdesk",
  "styledesk",
  "commentdesk",
  "chartdesk",
  "sectiondesk",
  "readesk",
  "picturedesk",
  "createdesk",
].flatMap((lane) =>
  loadCase(resolve("tests/dw001-qa/swarm", lane, "cases.cjs")),
);
for (const c of tests)
  it(c.name, async () => {
    const input = readFileSync(seed);
    const before = Buffer.from(c.seed ? await c.seed(input) : input);
    const file = join(
      base,
      (c.name === "create_document" ? "size" : c.name) + ".docx",
    );
    if (c.name !== "create_document")
      writeFileSync(file, before, { flag: "wx" });
    writeFileSync(join(base, c.name + ".docx.input"), before, { flag: "wx" });
    const name =
      "docx_" +
      ({ get_document_context: "get_context", create_document: "create" }[
        c.name
      ] || c.name);
    const args = { ...(c.localArgs || c.args), filePath: file };
    const issued = calls.length,
      saved = receipts.length;
    const start = performance.now();
    const result = await registry.executeTool(name, args, {
      workspaceRoot: base,
      sessionId: "fixture",
      toolCallId: randomUUID(),
    });
    const ms = performance.now() - start;
    const after = existsSync(file) ? readFileSync(file) : null;
    const row = {
      name: c.name,
      output: result.output,
      error: result.error,
      ms,
      before: sha(before),
      after: after && sha(after),
      passed: false,
    };
    rows.push(row);
    expect(result.error).toBeUndefined();
    expect(result.isError).not.toBe(true);
    expect(after).toBeTruthy();
    const readOnly = /^(get_document_context|list_styles|read_)/.test(c.name);
    expect(receipts.length - saved).toBe(readOnly ? 0 : 1);
    expect(calls.slice(issued)).toEqual(
      readOnly
        ? ["storage.begin:read"]
        : [
            "storage.begin:" +
              (c.name === "create_document" ? "create" : "write"),
            "storage.commit",
          ],
    );
    if (readOnly) expect(row.before).toEqual(row.after);
    else expect(row.before).not.toEqual(row.after);
    row.check = await c.verify({
      before,
      after,
      output: result.output,
      side: "local",
    });
    row.passed = true;
  });
afterAll(() => {
  setDesktopCapabilities();
  closeHeadlessSessions();
  vi.unstubAllGlobals();
  console.log("Evidence", base);
  writeFileSync(join(base, "report.json"), JSON.stringify(rows, null, 2));
  expect(network).not.toHaveBeenCalled();
  expect(rows.length).toBe(tests.length);
});
