import { fromByteArray } from "base64-js";
import { randomUUID } from "expo-crypto";
import {
  getDocumentAsync,
  type DocumentPickerAsset,
} from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import type { RemoteClient } from "../../../src/shared/RemoteClient";
import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
  UPLOAD_ACCEPT,
  UPLOAD_CHUNK_BYTES,
  uploadedAttachmentSchema,
  uploadNameSchema,
  type UploadedAttachment,
  type UploadResult,
} from "../../../src/shared/remoteUpload";
import { t } from "./attachmentText";

export type LocalAttachment = {
  name: string;
  size: number;
  uploadId: string;
  read(offset: number, length: number): Promise<Uint8Array>;
  release(): void;
};
export function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const mib = bytes >= 1024 * 1024;
  return (
    Number((bytes / (mib ? 1024 * 1024 : 1024)).toFixed(1)) +
    (mib ? " MiB" : " KiB")
  );
}
export const limits = t("Attachment limits")
  .replace("{count}", String(MAX_UPLOAD_FILES))
  .replace("{size}", fileSize(MAX_UPLOAD_BYTES));

class SelectionError extends Error {}

// SDK 55 generates a UUID v4 plus the source extension in the app's
// DocumentPicker cache on both Android and iOS. Never delete a source URI,
// a different cache entry, or anything below a nested directory.
function releaseCopy({ file, uri, name }: DocumentPickerAsset) {
  if (file || (Platform.OS !== "ios" && Platform.OS !== "android")) return;
  try {
    const cache = Paths.cache.uri.replace(/\/+$/, "");
    const prefix = cache + "/DocumentPicker/";
    if (!cache.startsWith("file:///") || !uri.startsWith(prefix)) return;
    const leaf = uri.slice(prefix.length);
    const generated =
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.([a-z0-9_-]*)$/i.exec(
        leaf,
      );
    if (!generated) return;
    const dot = name.lastIndexOf(".");
    const extension = dot < 0 ? "" : name.slice(dot + 1);
    if (generated[1] !== extension && !(dot === 0 && !generated[1])) return;
    const copy = new File(uri);
    if (copy.uri === uri && copy.exists) copy.delete();
  } catch {
    // The OS can purge its cache at any time, including during an upload.
  }
}

function prepare(asset: DocumentPickerAsset): LocalAttachment {
  const { file, uri, name, size } = asset;
  if (!uploadNameSchema.safeParse(name).success)
    throw new SelectionError(t("Unsupported attachment"));
  const native = file ? undefined : new File(uri);
  const bytes = file?.size ?? size ?? native!.size;
  if (!Number.isSafeInteger(bytes) || bytes < 1)
    throw new SelectionError(t("Empty attachment"));
  if (bytes > MAX_UPLOAD_BYTES) throw new SelectionError(limits);
  return {
    name,
    size: bytes,
    uploadId: randomUUID(),
    release: () => releaseCopy(asset),
    async read(offset, length) {
      // Expo File.slice reads the whole file on native. Close the handle before
      // waiting for an RPC so cancellation never retains an open file.
      if (file)
        return new Uint8Array(
          await file.slice(offset, offset + length).arrayBuffer(),
        );
      if (native!.size !== bytes) throw new Error("Cached file size changed");
      const handle = native!.open();
      try {
        handle.offset = offset;
        return handle.readBytes(length);
      } finally {
        handle.close();
      }
    },
  };
}

export async function chooseAttachments(existing: number) {
  if (existing >= MAX_UPLOAD_FILES) throw new SelectionError(limits);
  const result = await getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
    base64: false,
    type: Platform.OS === "web" ? UPLOAD_ACCEPT : "*/*",
  });
  if (result.canceled) return [];
  // The web picker also creates object URLs. Only the File objects are used.
  for (const asset of result.assets)
    if (asset.file && asset.uri?.startsWith("blob:"))
      URL.revokeObjectURL(asset.uri);
  try {
    if (existing + result.assets.length > MAX_UPLOAD_FILES)
      throw new SelectionError(limits);
    return result.assets.map(prepare);
  } catch (error) {
    result.assets.forEach(releaseCopy);
    throw error;
  }
}
export function uploadFailure(error: unknown, picking = false) {
  if (error instanceof SelectionError) return error.message;
  if (picking) return t("Unable to read file");
  switch ((error as { code?: string })?.code) {
    case "FORBIDDEN":
    case "ACCESS_DENIED":
      return t("Upload denied");
    case "METHOD_NOT_FOUND":
      return t("Update desktop");
    case "WORKSPACE_BUSY":
      return t("Workspace busy");
    case "CONFLICT":
      return t("Upload conflict");
    case "IO_ERROR":
      return t("Unable to save");
    case "NOT_FOUND":
      return t("Session unavailable");
    case "SYNC_INTERRUPTED":
      return t("Connection interrupted");
    case "TOO_LARGE":
    case "PAYLOAD_TOO_LARGE":
      return limits;
    case "UNSUPPORTED_FILE":
      return t("Unsupported attachment");
    default:
      return t("Upload failed");
  }
}

export async function uploadFile(
  remote: Pick<RemoteClient, "request">,
  scope: { workspaceId: string; sessionId: string },
  file: LocalAttachment,
  signal: AbortSignal,
  onStart: () => void,
  progress: (received: number) => void,
): Promise<UploadedAttachment | undefined> {
  const { name, size, uploadId } = file;
  let offset = 0;
  while (!signal.aborted) {
    const length = Math.min(UPLOAD_CHUNK_BYTES, size - offset);
    let bytes: Uint8Array;
    try {
      bytes = await file.read(offset, length);
      if (bytes.byteLength !== length) throw new Error();
    } catch {
      throw new SelectionError(t("Unable to read file"));
    }
    if (signal.aborted) return;
    if (offset === 0) onStart();
    const { received, attachment } = await remote.request<UploadResult>({
      method: "attachment.upload",
      params: {
        ...scope,
        name,
        size,
        uploadId,
        offset,
        data: fromByteArray(bytes),
      },
    });
    if (signal.aborted) return;
    // The first chunk of a retry can acknowledge several previously accepted
    // chunks, or return the original receipt if the last reply was lost.
    if (received === size) {
      const result = uploadedAttachmentSchema.parse(attachment);
      if (
        result.id !== uploadId ||
        result.size !== size ||
        result.name !== name
      )
        throw new Error("Unexpected attachment receipt");
      return result;
    }
    if (
      attachment ||
      !Number.isSafeInteger(received) ||
      received < offset + length ||
      received > size ||
      received % UPLOAD_CHUNK_BYTES !== 0
    )
      throw new Error("Invalid attachment offset");
    offset = received;
    progress(received);
  }
}
