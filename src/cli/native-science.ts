import {
  connectNativeScience,
  nativeScienceError,
  NativeScienceError,
  type NativeScienceCredentials,
} from "../sdk/native-science";

const commands = {
  status: [0],
  projects: [0],
  workspaces: [0],
  models: [0],
  sessions: [1],
  create: [2],
  history: [2, 5],
  send: [3, 5],
  abort: [2],
  respond: [4],
  mcp: [0],
} as const;
const help = [
  "native-science <command>  (JSON output, except MCP)",
  "  status | projects | workspaces | models",
  "  sessions <workspace-id>",
  "  create <workspace-id> <title>",
  "  history <workspace-id> <session-id> [before|after <host-epoch> <message-id>]",
  "  send <workspace-id> <session-id> <command-uuid> [<provider-id> <model-id>]  < prompt.txt",
  "  abort <workspace-id> <session-id>",
  "  respond <workspace-id> <session-id> <request-id> approve|deny",
  "  mcp  (stdio only, requires NATIVE_SCIENCE_MCP_ACCESS=read|operate|full)",
  "Required NATIVE_SCIENCE_ variables: ORIGIN, TOKEN, DEVICE_ID, SIGNING_KEY, HOST_ID, HOST_PUBLIC_KEY.",
  "Exit codes: 0 success, 2 usage, 3 credentials or access, 4 missing resource, 5 offline or timeout, 6 other failure.",
].join("\n");

async function promptFromPipe() {
  if (process.stdin.isTTY) throw new NativeScienceError("INVALID_REQUEST");
  let prompt = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) {
    prompt += part;
    if (prompt.length > 100000) throw new NativeScienceError("INVALID_REQUEST");
  }
  if (!prompt.trim()) throw new NativeScienceError("INVALID_REQUEST");
  return prompt;
}
function exitCode(code: string) {
  if (code === "INVALID_REQUEST") return 2;
  if (["CREDENTIALS_REQUIRED", "FORBIDDEN", "HOST_KEY_MISMATCH"].includes(code))
    return 3;
  if (code === "NOT_FOUND") return 4;
  if (code === "OFFLINE" || code === "TIMEOUT") return 5;
  return 6;
}

export async function runNativeScience(args: string[], env: NodeJS.ProcessEnv) {
  if (
    !args.length ||
    (args.length === 1 && ["--help", "help", "-h"].includes(args[0]))
  ) {
    console.log(help);
    return 0;
  }
  const [name, ...params] = args;
  const command = name as keyof typeof commands;
  const [workspaceId, sessionId, arg, extra, last] = params;
  const mode = env.NATIVE_SCIENCE_MCP_ACCESS;
  try {
    if (
      !Object.hasOwn(commands, command) ||
      !(commands[command] as readonly number[]).includes(params.length) ||
      (command === "history" &&
        arg !== undefined &&
        arg !== "before" &&
        arg !== "after") ||
      (command === "respond" && extra !== "approve" && extra !== "deny") ||
      (command === "mcp" &&
        mode !== "read" &&
        mode !== "operate" &&
        mode !== "full")
    )
      throw new NativeScienceError("INVALID_REQUEST");

    const credentials: NativeScienceCredentials = {
      origin: env.NATIVE_SCIENCE_ORIGIN ?? "",
      token: env.NATIVE_SCIENCE_TOKEN ?? "",
      deviceId: env.NATIVE_SCIENCE_DEVICE_ID ?? "",
      signingKey: env.NATIVE_SCIENCE_SIGNING_KEY ?? "",
      hostId: env.NATIVE_SCIENCE_HOST_ID ?? "",
      hostPublicKey: env.NATIVE_SCIENCE_HOST_PUBLIC_KEY ?? "",
    };
    const sdk = await connectNativeScience(credentials);
    const json = (value: unknown) =>
      JSON.stringify(value, (_key, field) =>
        typeof field === "string"
          ? field
              .replaceAll(credentials.token, "[REDACTED]")
              .replaceAll(credentials.signingKey, "[REDACTED]")
          : field,
      );
    try {
      let result: unknown;
      switch (command) {
        case "status":
          result = {
            hostId: credentials.hostId,
            capabilities: await sdk.capabilities(),
          };
          break;
        case "projects":
          result = (await sdk.catalog()).projects;
          break;
        case "workspaces":
          result = (await sdk.catalog()).workspaces;
          break;
        case "models":
          result = await sdk.models();
          break;
        case "sessions":
          result = await sdk.sessions(workspaceId);
          break;
        case "create":
          result = await sdk.create(workspaceId, sessionId);
          break;
        case "history":
          result = await sdk.history(
            workspaceId,
            sessionId,
            arg ? { hostEpoch: extra, [arg]: last } : undefined,
          );
          break;
        case "send":
          result = await sdk.send(
            workspaceId,
            sessionId,
            await promptFromPipe(),
            arg,
            extra === undefined
              ? undefined
              : { providerId: extra, modelId: last },
          );
          break;
        case "abort":
          result = await sdk.abort(workspaceId, sessionId);
          break;
        case "respond":
          result = await sdk.respond(
            workspaceId,
            sessionId,
            arg,
            extra === "approve",
          );
          break;
        case "mcp": {
          const { serveStdio } = await import("./native-science-mcp");
          await serveStdio(sdk, mode, json);
          return 0;
        }
      }
      console.log(json(result));
      return 0;
    } finally {
      sdk.close();
    }
  } catch (error) {
    const { code } = nativeScienceError(error);
    console.error(JSON.stringify({ error: { code } }));
    return exitCode(code);
  }
}
