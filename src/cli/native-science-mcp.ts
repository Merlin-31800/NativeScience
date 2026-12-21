import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { remoteModelSelectionSchema } from "../shared/remoteProtocol";
import { turnPageRequestSchema } from "../shared/turnPages";
import {
  NativeScienceError,
  nativeScienceError,
  type NativeScienceClient,
} from "../sdk/native-science";

/** The launching user fixes the access level. Nothing in a tool call can
 * choose a different identity, endpoint, workspace path or access level. */
export async function serveStdio(
  sdk: NativeScienceClient,
  mode: string | undefined,
  json: (value: unknown) => string,
) {
  if (mode !== "read" && mode !== "operate" && mode !== "full")
    throw new NativeScienceError("INVALID_REQUEST");
  const server = new McpServer({ name: "native-science", version: "1.0.0" });
  const workspace = { workspaceId: z.string().min(1) };
  const session = { ...workspace, sessionId: z.string().min(1) };
  async function call(task: () => Promise<unknown>) {
    try {
      return { content: [{ type: "text" as const, text: json(await task()) }] };
    } catch (error) {
      return {
        isError: true,
        content: [
          { type: "text" as const, text: nativeScienceError(error).code },
        ],
      };
    }
  }
  server.registerTool(
    "workspaces",
    {
      description: "List workspaces shared by the paired computer",
      inputSchema: z.object({}).strict(),
    },
    () => call(async () => (await sdk.catalog()).workspaces),
  );
  server.registerTool(
    "models",
    {
      description: "List available remote models",
      inputSchema: z.object({}).strict(),
    },
    () => call(sdk.models),
  );
  server.registerTool(
    "sessions",
    {
      description: "List sessions of one shared workspace",
      inputSchema: z.object(workspace).strict(),
    },
    (p) => call(() => sdk.sessions(p.workspaceId)),
  );
  const cursor = turnPageRequestSchema
    .innerType()
    .omit({ workspaceId: true, sessionId: true });
  server.registerTool(
    "history",
    {
      description: "Read the latest or adjacent page of a conversation",
      inputSchema: z.object({ ...session, cursor: cursor.optional() }).strict(),
    },
    (p) => call(() => sdk.history(p.workspaceId, p.sessionId, p.cursor)),
  );
  if (mode === "operate" || mode === "full") {
    server.registerTool(
      "create",
      {
        description: "Create one session in a shared workspace",
        inputSchema: z
          .object({ ...workspace, title: z.string().trim().min(1).max(100) })
          .strict(),
      },
      (p) => call(() => sdk.create(p.workspaceId, p.title)),
    );
    server.registerTool(
      "send",
      {
        description:
          "Submit a user prompt. Reuse the same commandId on uncertain retry.",
        inputSchema: z
          .object({
            ...session,
            prompt: z.string().trim().min(1).max(100000),
            commandId: z.string().uuid(),
            model: remoteModelSelectionSchema.optional(),
          })
          .strict(),
      },
      (p) =>
        call(() =>
          sdk.send(p.workspaceId, p.sessionId, p.prompt, p.commandId, p.model),
        ),
    );
    server.registerTool(
      "abort",
      {
        description: "Stop the active turn in this session",
        inputSchema: z.object(session).strict(),
      },
      (p) => call(() => sdk.abort(p.workspaceId, p.sessionId)),
    );
  }
  if (mode === "full") {
    server.registerTool(
      "respond",
      {
        description: "Approve or deny a specific pending request",
        inputSchema: z
          .object({
            ...session,
            requestId: z.string().min(1).max(200),
            approved: z.boolean(),
          })
          .strict(),
      },
      (p) =>
        call(() =>
          sdk.respond(p.workspaceId, p.sessionId, p.requestId, p.approved),
        ),
    );
  }
  const transport = new StdioServerTransport();
  const finished = new Promise<void>((resolve) => {
    server.server.onclose = resolve;
    process.stdin.once("end", resolve);
  });
  try {
    await server.connect(transport);
    await finished;
  } finally {
    await server.close();
  }
}
