import { join } from "node:path";
import type { UploadedAttachment } from "../../shared/remoteUpload";
import type { ChatAttachment } from "../../shared/types";
import { MAX_TOTAL_IMAGE_BYTES } from "../host/imageAttachmentUtils";
import { resolveMobileAttachments } from "./PhoneUploads";

/** Keep uploads out of the relay transcript. Documents are workspace references;
 * only verified local images are loaded by the Host's normal attachment reader. */
export async function preparePhoneMessage(
  workspace: string,
  prompt: string,
  uploads: UploadedAttachment[] | undefined,
  allowed: () => boolean,
) {
  if (!uploads?.length) return { prompt };
  const check = () => {
    if (!allowed())
      throw Object.assign(new Error("当前工作区未开放附件上传"), {
        code: "FORBIDDEN",
      });
  };
  check();
  const attachments = await resolveMobileAttachments(
    workspace,
    uploads,
    allowed,
  );
  check();
  if (attachments.reduce((n, item) => n + item.size, 0) > MAX_TOTAL_IMAGE_BYTES)
    throw Object.assign(new Error("本次图片总量超过 20 MiB，请分批发送"), {
      code: "INVALID_REQUEST",
    });
  return formatMessage(prompt, uploads, attachments);
}

function formatMessage(
  prompt: string,
  uploads: UploadedAttachment[],
  attachments: ChatAttachment[],
) {
  const references = uploads
    .map((item) => "@" + JSON.stringify(item.relativePath))
    .join("\n");
  return {
    prompt: prompt + "\n\n" + references,
    ...(attachments.length
      ? {
          attachments,
          uploadDigests: Object.fromEntries(
            uploads
              .filter((item) => item.mimeType)
              .map((item) => [item.id, item.sha256]),
          ),
        }
      : {}),
  };
}

/** Reconstruct a digest for an already recorded command. Never send these
 * unverified metadata to the agent or open the paths on disk. */
export function describePhoneMessage(
  workspace: string,
  prompt: string,
  uploads: UploadedAttachment[],
) {
  return formatMessage(
    prompt,
    uploads,
    uploads.flatMap(({ id, name, mimeType, size, relativePath }) =>
      mimeType
        ? [
            {
              id,
              type: "image" as const,
              name,
              mimeType,
              size,
              path: join(workspace, relativePath),
            },
          ]
        : [],
    ),
  );
}
