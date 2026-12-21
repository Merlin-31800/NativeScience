import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentEngine } from "../src/main/agent/core/AgentEngine";
import { exitPlanModeTool } from "../src/main/agent/tools/planModeTools";
import type { ApprovalRequest, PermissionMode } from "../src/shared/types";

vi.mock("@shared/types", () => import("../src/shared/types"));
vi.mock("../src/renderer/src/components/word/ai/protocol", () => ({
  OPS_GUIDE: "",
  HTML_RULES: "",
}));

const plan = "# 分批分析\n\n- 先核对样本\n- 再验证结果";
async function fixture(
  mode: PermissionMode,
  readOnly = false,
  deny = false,
  name = "ExitPlanMode",
) {
  const workspace = await mkdtemp(join(tmpdir(), "phone-review-"));
  let first = true;
  const engine = new AgentEngine({
    workspaceRoot: workspace,
    customMemoryDir: join(workspace, ".nexus", "memory"),
    memoryPolicy: { extractMemoriesEnabled: false },
    permissionMode: mode,
    permissionRules: deny
      ? [{ behavior: "deny", ruleStr: "ExitPlanMode", source: "session" }]
      : [],
    customProvider: {
      async chatStream() {
        const toolCalls = first
          ? [{ id: "plan1", name, arguments: { plan } }]
          : [];
        first = false;
        return {
          fullThinking: "",
          fullContent: toolCalls.length ? "" : "done",
          toolCalls,
        };
      },
    },
  });
  onTestFinished(async () => {
    await engine.dispose();
    await rm(workspace, { recursive: true, force: true });
  });
  engine.setSessionReadOnly(readOnly);
  const execute = vi.fn(exitPlanModeTool.execute);
  engine.getToolRegistry().registerTool({ ...exitPlanModeTool, execute });
  const requests: ApprovalRequest[] = [];
  const run = async (approve: boolean, feedback?: string) => {
    engine.on("event", (event) => {
      if (event.type !== "approval_required") return;
      requests.push(event.request);
      engine.respondApproval(event.request.id, approve, feedback);
    });
    const result = await engine.run("review", { sessionId: "demo" });
    return result.messages
      .filter((m) => m.role === "tool")
      .map((m) => JSON.stringify(m.content))
      .join("");
  };
  return {
    engine,
    requests,
    execute,
    run,
    file: join(workspace, ".nexus", "plans", "plan-demo.md"),
  };
}
it("returns plan feedback to the model, without executing the proposed plan", async () => {
  const f = await fixture("ask");
  const tool = await f.run(false, "先核对数据，再改正文");
  expect(f.requests).toHaveLength(1);
  expect(tool).toContain("先核对数据，再改正文");
  expect(f.execute).not.toHaveBeenCalled();
  await expect(readFile(f.file, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});
it("continues with the approved plan when the host permits implementation", async () => {
  const f = await fixture("ask");
  await f.run(true);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].planReadOnly).not.toBe(true);
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(await readFile(f.file, "utf8")).toBe(plan);
});
it("allows review of a read-only plan without leaving the mode or executing the tool", async () => {
  const f = await fixture("plan", true);
  const tool = await f.run(true);
  expect(f.requests).toMatchObject([
    { planReadOnly: true, arguments: { plan } },
  ]);
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.engine.getPermissionMode()).toBe("plan");
  expect(tool).toContain("read-only");
  await expect(readFile(f.file, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});
it("allows revisions during a read-only turn and preserves the approval boundary", async () => {
  const f = await fixture("plan", true);
  expect(await f.run(false, "再写一版")).toContain("再写一版");
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.engine.getPermissionMode()).toBe("plan");
});
it("does not turn an explicit tool denial into a plan request", async () => {
  const f = await fixture("plan", true, true);
  await f.run(true);
  expect(f.requests).toEqual([]);
  expect(f.execute).not.toHaveBeenCalled();
});
it("checks the current write policy again before executing an approved plan", async () => {
  const f = await fixture("ask");
  f.engine.on("event", (event) => {
    if (event.type === "approval_required") {
      f.engine.setSessionReadOnly(true);
      f.engine.setPermissionMode("plan");
    }
  });
  await f.run(true);
  expect(f.requests).toHaveLength(1);
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.engine.getPermissionMode()).toBe("plan");
  await expect(readFile(f.file, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});
it("honors an explicit denial matching the tool alias", async () => {
  const f = await fixture("ask", false, false, "exit_plan_mode");
  f.engine
    .getPermissionEngine()
    .addRule({
      behavior: "deny",
      ruleStr: "exit_plan_mode",
      source: "session",
    });
  await f.run(true);
  expect(f.requests).toHaveLength(0);
  expect(f.execute).not.toHaveBeenCalled();
});
it("keeps unattended read-only tasks closed to interaction", async () => {
  const f = await fixture("bypass", true);
  f.engine.setSessionCronContext(true);
  await f.run(true);
  expect(f.requests).toEqual([]);
  expect(f.execute).not.toHaveBeenCalled();
});
it("preserves a review note even when an approval arrives before registration", async () => {
  const f = await fixture("ask");
  const request = {
    id: "early",
    toolCallId: "one",
    toolName: "ExitPlanMode",
    arguments: { plan },
    timestamp: 0,
    promptMessage: "approve",
  };
  f.engine.respondApproval(request.id, false, "增加风险分析");
  await expect(f.engine.requestApproval(request)).resolves.toMatchObject({
    approved: false,
    reason: "增加风险分析",
  });
});
