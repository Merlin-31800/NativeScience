import { z } from "zod";
import type { HostEventEnvelope } from "./agentHostProtocol";
import type { PermissionMode, SessionRecord } from "./types";
import {
  remoteFileListSchema,
  remoteFileReadSchema,
  remoteFileWriteSchema,
  type RemoteFileCapabilities,
} from "./remoteFiles";
import {
  gitStatusSchema,
  gitDiffSchema,
  type GitCapabilities,
} from "./remoteGit";
import { turnPageRequestSchema, type TurnPageInfo } from "./turnPages";
import { phoneGitMutationSchema } from "./gitMutation";
import { queueListSchema, queueUpdateSchema } from "./remoteTaskQueue";
import {
  uploadChunkSchema,
  uploadListSchema,
  uploadCancelSchema,
} from "./remoteUpload";

export const REMOTE_VERSION = 1 as const;
export const remotePermissionModeSchema = z.enum([
  "plan",
  "ask",
  "guarded",
  "bypass",
]);
/** The computer's policy is the upper bound, never a phone-controlled default. */
export function permittedRemoteModes(
  ceiling: PermissionMode,
): PermissionMode[] {
  const order = remotePermissionModeSchema.options;
  return order.slice(0, order.indexOf(ceiling) + 1);
}
const id = z.string().uuid();
export const remoteModelSelectionSchema = z
  .object({
    providerId: z.string().min(1).max(200),
    modelId: z.string().min(1).max(200),
  })
  .strict();
export type RemoteModelSelection = z.infer<typeof remoteModelSelectionSchema>;
export interface RemoteModelCatalog {
  models: Array<
    RemoteModelSelection & { providerName: string; modelName: string }
  >;
  defaultModel?: RemoteModelSelection;
}
// Existing desktop schedules use IDs such as "cron-scheduled".
const sessionId = z
  .string()
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const workspaceId = z
  .string()
  .max(200)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .optional();
export const remoteSessionScopeSchema = z
  .object({ sessionId, workspaceId })
  .strict();
const runScope = remoteSessionScopeSchema.extend({
  expectedRunId: z.string().min(1).max(200).optional(),
});
export interface RemoteCapabilities
  extends Partial<RemoteFileCapabilities>,
    GitCapabilities {
  workspaceCatalog?: true;
  writableWorkspaceIds?: string[];
  taskQueue?: true;
  attachmentUpload?: true;
  steer?: true;
  planFeedback?: true;
  permissionModes?: PermissionMode[];
  desktopPermissionMode?: PermissionMode;
  multiSession?: true;
  /** Host checks expectedRunId immediately before abort or approval. */
  runGuard?: true;
  /** Probe the last emitted event, including when the last packet was lost. */
  sessionRevision?: true;
  history?: { turns: true; pageSize: number };
}
export const remoteRequestSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("capabilities.get"),
    params: z.object({}).strict(),
  }),
  z.object({
    method: z.literal("file.list"),
    params: remoteFileListSchema.extend({ workspaceId }),
  }),
  z.object({
    method: z.literal("file.read"),
    params: remoteFileReadSchema.extend({ workspaceId }),
  }),
  z.object({
    method: z.literal("file.write"),
    params: remoteFileWriteSchema.extend({ workspaceId: workspaceId.unwrap() }),
  }),
  z.object({
    method: z.literal("git.mutate"),
    params: phoneGitMutationSchema,
  }),
  z.object({ method: z.literal("queue.list"), params: queueListSchema }),
  z.object({
    method: z.literal("attachment.cancel"),
    params: uploadCancelSchema,
  }),
  z.object({
    method: z.literal("attachment.upload"),
    params: uploadChunkSchema,
  }),
  z.object({
    method: z.literal("turn.steer"),
    params: z
      .object({
        workspaceId: workspaceId.unwrap(),
        sessionId,
        expectedRunId: z.string().trim().min(1).max(200),
        commandId: id,
        prompt: z.string().trim().min(1).max(20000),
        uploads: uploadListSchema.optional(),
      })
      .strict(),
  }),
  z.object({ method: z.literal("queue.update"), params: queueUpdateSchema }),
  z.object({
    method: z.literal("git.status"),
    params: gitStatusSchema.extend({ workspaceId }),
  }),
  z.object({
    method: z.literal("git.diff"),
    params: gitDiffSchema.extend({ workspaceId }),
  }),
  z.object({
    method: z.literal("model.list"),
    params: z.object({}).strict(),
  }),
  z.object({
    method: z.literal("workspace.list"),
    params: z.object({}).strict(),
  }),
  z.object({
    method: z.literal("workspace.catalog"),
    params: z.object({}).strict(),
  }),
  z.object({
    method: z.literal("session.list"),
    params: z.object({ workspace: z.string().min(1), workspaceId }).strict(),
  }),
  z.object({
    method: z.literal("session.get"),
    params: remoteSessionScopeSchema,
  }),
  z.object({
    method: z.literal("session.revision"),
    params: remoteSessionScopeSchema,
  }),
  z.object({
    method: z.literal("session.subscribe"),
    params: remoteSessionScopeSchema.extend({
      multi: z.literal(true).optional(),
      turns: z.literal(true).optional(),
    }),
  }),
  z.object({
    method: z.literal("session.history"),
    params: turnPageRequestSchema,
  }),
  z.object({
    method: z.literal("session.unsubscribe"),
    params: z.object({ sessionId }).strict(),
  }),
  z.object({
    method: z.literal("session.create"),
    params: z
      .object({
        workspace: z.string().min(1),
        workspaceId,
        title: z.string().min(1).max(100),
      })
      .strict(),
  }),
  z.object({
    method: z.literal("turn.send"),
    params: z
      .object({
        sessionId,
        workspaceId,
        prompt: z.string().trim().min(1).max(100000),
        uploads: uploadListSchema.optional(),
        retryUploadReceipt: z.literal(true).optional(),
        commandId: id,
        model: remoteModelSelectionSchema.optional(),
        permissionMode: remotePermissionModeSchema.optional(),
      })
      .strict(),
  }),
  z.object({
    method: z.literal("turn.abort"),
    params: runScope,
  }),
  z.object({
    method: z.literal("approval.respond"),
    params: runScope
      .extend({
        requestId: z.string().min(1).max(200),
        approved: z.boolean(),
        feedback: z.string().trim().min(1).max(2000).optional(),
      })
      .refine((p) => !p.feedback || (!p.approved && !!p.expectedRunId)),
  }),
]);
export const remoteEnvelopeSchema = z
  .object({
    version: z.literal(REMOTE_VERSION),
    id,
    request: remoteRequestSchema,
  })
  .strict();
export type RemoteRequest = z.infer<typeof remoteRequestSchema>;
export type RemoteEnvelope = z.infer<typeof remoteEnvelopeSchema>;
export type RemoteReply =
  | {
      type: "response";
      id: string;
      result?: unknown;
      error?: { code: string; message: string };
    }
  // The originating subscribe request id identifies the stream generation.
  | { type: "events"; batch: HostEventEnvelope[]; subscriptionId?: string }
  | { type: "challenge"; nonce: string }
  | { type: "authenticated" };
export interface RemoteSessionRevision {
  hostEpoch: string;
  seq: number;
}
export interface RemoteSnapshot extends RemoteSessionRevision {
  session: SessionRecord;
  history?: TurnPageInfo;
}
export interface RemoteDevice {
  id: string;
  name: string;
  kind: "computer" | "phone";
  publicKey: string;
  signingKey: string;
}
export interface RemoteHost extends RemoteDevice {
  online: boolean;
  enabled: boolean;
}
export interface AccessRequest {
  phone: RemoteDevice;
  status: "pending" | "approved" | "revoked";
}
export interface RemoteStatus {
  configured: boolean;
  enabled: boolean;
  connected: boolean;
  email?: string;
  error?: string;
  host?: RemoteDevice;
  requests: Array<AccessRequest & { code: string }>;
  workspaces: string[];
  workspaceIds?: string[];
  writableWorkspaceIds?: string[];
}
export interface RemoteDesktopAPI {
  status(): Promise<RemoteStatus>;
  login(input: { email: string; password: string }): Promise<void>;
  register(input: {
    email: string;
    password: string;
    name: string;
  }): Promise<void>;
  recover(email: string): Promise<void>;
  logout(): Promise<void>;
  enable(enabled: boolean): Promise<void>;
  exposeCurrentWorkspace(expose: boolean, workspaceId?: string): Promise<void>;
  setWorkspaceWriteAccess(allow: boolean, workspaceId: string): Promise<void>;
  decide(phoneId: string, approved: boolean): Promise<void>;
}
