import { z } from "zod";

export const FILE_TEXT_LIMIT = 256 * 1024;
export const FILE_IMAGE_LIMIT = 512 * 1024;
export const FILE_LIST_PAGE = 200;
export const FILE_LIST_SCAN_LIMIT = 10000;
export const remoteFilePathSchema = z
  .string()
  .max(4096)
  .refine(
    (value) =>
      value === "" ||
      value
        .split("/")
        .every(
          (part) =>
            part.length > 0 &&
            part.length <= 255 &&
            part !== "." &&
            part !== ".." &&
            !/[\\:\x00-\x1f\x7f-\x9f<>"|?*]/.test(part) &&
            !/[. ]$/.test(part) &&
            !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
        ),
    "必须使用工作区内的相对路径",
  );
export const remoteFileListSchema = z
  .object({
    workspace: z.string().min(1),
    path: remoteFilePathSchema.default(""),
    showHidden: z.boolean().default(false),
    cursor: z
      .string()
      .regex(/^[a-f0-9]{64}\.[1-9]\d{0,4}$/)
      .optional(),
  })
  .strict();
export const remoteFileReadSchema = z
  .object({
    workspace: z.string().min(1),
    path: remoteFilePathSchema.refine((path) => path.length > 0),
  })
  .strict();
export const remoteFileWriteSchema = remoteFileReadSchema
  .extend({
    version: z.string().regex(/^[a-f0-9]{64}$/),
    content: z.string().max(FILE_TEXT_LIMIT),
  })
  .strict();
export type RemoteFileWriteInput = z.infer<typeof remoteFileWriteSchema>;
export type RemoteFileListInput = z.input<typeof remoteFileListSchema>;
export interface RemoteFileEntry {
  name: string;
  path: string;
  kind: "directory" | "file" | "symlink" | "other";
  bytes?: number;
  updatedAt?: number;
  protected?: boolean;
}
export interface RemoteDirectory {
  path: string;
  entries: RemoteFileEntry[];
  nextCursor?: string;
  limited: boolean;
}
export type RemoteFile = { path: string; bytes: number; updatedAt: number } & (
  | {
      kind: "text";
      content: string;
      language: string;
      markdown: boolean;
      version?: string;
    }
  | { kind: "image"; data: string; mime: string; width: number; height: number }
  | { kind: "unsupported"; reason: string }
);
export interface RemoteFileCapabilities {
  files: {
    readOnly: true;
    textLimit: number;
    imageLimit: number;
    pageSize: number;
  };
}
export function parentFilePath(path: string) {
  return path.split("/").slice(0, -1).join("/");
}
export function fileBreadcrumbs(path: string) {
  const parts = path.split("/").filter(Boolean);
  return [
    { name: "工作区", path: "" },
    ...parts.map((name, index) => ({
      name,
      path: parts.slice(0, index + 1).join("/"),
    })),
  ];
}
export function resolveFileLink(
  current: string,
  href: string,
): { path: string; directory: boolean } | null {
  let value: string;
  try {
    value = decodeURIComponent(href.split("#")[0].split("?")[0]);
  } catch {
    return null;
  }
  if (
    !value ||
    /^[a-z][a-z0-9+.-]*:/i.test(value) ||
    value.startsWith("/") ||
    value.includes("\\")
  )
    return null;
  const parts = parentFilePath(current).split("/").filter(Boolean);
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  const path = parts.join("/");
  return remoteFilePathSchema.safeParse(path).success
    ? { path, directory: value.endsWith("/") || path === "" }
    : null;
}
