import { z } from "zod";
import { remoteFilePathSchema } from "./remoteFiles";
export const GIT_CHANGE_LIMIT = 500;
export const GIT_DIFF_LIMIT = 256 * 1024;
export const GIT_DIFF_LINES = 5000;
export const gitStatusSchema = z
  .object({ workspace: z.string().min(1) })
  .strict();
export const gitAreaSchema = z.enum(["staged", "working", "untracked"]);
export type GitArea = z.infer<typeof gitAreaSchema>;
export const gitDiffSchema = gitStatusSchema
  .extend({
    path: remoteFilePathSchema.refine((p) => p.length > 0),
    area: gitAreaSchema,
    version: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export interface GitChange {
  path: string;
  oldPath?: string;
  area: GitArea;
  status: string;
  version: string;
  blocked?: string;
}
export interface GitStatus {
  branch: string;
  changes: GitChange[];
  limited: boolean;
  omitted: number;
  readOnly: true;
}
export interface GitDiff {
  path: string;
  area: GitArea;
  kind: "patch" | "unavailable";
  patch?: string;
  reason?: string;
  additions: number;
  deletions: number;
}
export interface GitCapabilities {
  git?: { readOnly: true; changeLimit: number; diffLimit: number };
}
export type DesktopGitMode = "uncommitted" | "base" | "all";
export interface DesktopGitApi {
  mutate?(input: import('./gitMutation').GitMutation): Promise<import('./gitMutation').GitMutationResult>;
  status(workspace:string, workspaceId?:string, mode?:DesktopGitMode, base?:string): Promise<GitStatus & {baseBranch?:string; mergeBase?:string}>;
  diff(workspace:string, change:GitChange, workspaceId?:string, mode?:DesktopGitMode, base?:string): Promise<GitDiff>;
}
export interface DiffLine {
  type: "meta" | "hunk" | "context" | "add" | "delete";
  text: string;
  old?: number;
  next?: number;
}
export function diffLines(patch: string): DiffLine[] {
  let old = 0,
    next = 0,
    left = 0,
    right = 0;
  return patch
    .replace(/\n$/, "")
    .split("\n")
    .map((text) => {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (hunk) {
        old = +hunk[1];
        left = +(hunk[2] ?? 1);
        next = +hunk[3];
        right = +(hunk[4] ?? 1);
        return { type: "hunk", text };
      }
      if (left || right) {
        if (text.startsWith("+")) {
          right--;
          return { type: "add", text: text.slice(1), next: next++ };
        }
        if (text.startsWith("-")) {
          left--;
          return { type: "delete", text: text.slice(1), old: old++ };
        }
        if (text.startsWith(" ")) {
          left--;
          right--;
          return {
            type: "context",
            text: text.slice(1),
            old: old++,
            next: next++,
          };
        }
      }
      return { type: "meta", text };
    });
}
