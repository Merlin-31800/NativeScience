import { z } from "zod";
import { remoteFilePathSchema } from "./remoteFiles";

export const UPLOAD_CHUNK_BYTES = 192 * 1024;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 5;
export const UPLOAD_DIRECTORY = "Mobile uploads";
export const UPLOAD_ACCEPT = [
  ".txt,.md,.markdown,.mdx,.rtf,.log,.csv,.tsv,.json,.jsonl,.yaml,.yml,.xml,.toml,.tex,.bib",
  ".html,.css,.ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.ipynb,.r,.rs,.go,.java,.c,.h,.cpp,.hpp,.cs,.sql,.vue,.swift,.kt,.php,.rb,.sh",
  ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp",
  ".png,.jpg,.jpeg,.gif,.webp,.heic,.heif,.bmp,.tif,.tiff,.svg",
].join(",");
const extensions = new Set(UPLOAD_ACCEPT.split(","));

export const uploadNameSchema = remoteFilePathSchema.refine(
  (name) =>
    name.length <= 180 &&
    name === name.trim() &&
    !name.startsWith(".") &&
    !/[/\u2028-\u202e\u2066-\u2069\ud800-\udfff]/u.test(name) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *\./i.test(
      name,
    ) &&
    new TextEncoder().encode(name).length <= 180 &&
    extensions.has(name.slice(name.lastIndexOf(".")).toLowerCase()),
);
const size = z.number().int().min(1).max(MAX_UPLOAD_BYTES);
const id = z.string().uuid();

export const uploadCancelSchema = z
  .object({
    sessionId: z
      .string()
      .max(200)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    workspaceId: z
      .string()
      .max(200)
      .regex(/^[a-zA-Z0-9_-]+$/),
    uploadId: id,
  })
  .strict();
export type UploadCancel = z.infer<typeof uploadCancelSchema>;

// Check the exact decoded size and the unused padding bits, including on
// platforms where Buffer and atob are unavailable.
export const uploadChunkSchema = uploadCancelSchema
  .extend({
    name: uploadNameSchema,
    size,
    offset: z
      .number()
      .int()
      .nonnegative()
      .lt(MAX_UPLOAD_BYTES)
      .multipleOf(UPLOAD_CHUNK_BYTES),
    data: z
      .string()
      .min(4)
      .max((UPLOAD_CHUNK_BYTES / 3) * 4),
  })
  .strict()
  .refine(({ offset, size, data }) => {
    const bytes = Math.min(size - offset, UPLOAD_CHUNK_BYTES);
    if (
      bytes <= 0 ||
      data.length !== Math.ceil(bytes / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    )
      return false;
    if (bytes % 3 === 1) return /[AQgw]==$/.test(data);
    if (bytes % 3 === 2) return /[AEIMQUYcgkosw048]=$/.test(data);
    return !data.endsWith("=");
  });
export type UploadChunk = z.infer<typeof uploadChunkSchema>;

export const uploadedAttachmentSchema = z
  .object({
    id,
    name: uploadNameSchema,
    size,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    relativePath: remoteFilePathSchema,
    mimeType: z
      .enum(["image/png", "image/jpeg", "image/gif", "image/webp"])
      .optional(),
  })
  .strict()
  .refine(
    (item) =>
      item.relativePath === [UPLOAD_DIRECTORY, item.id, item.name].join("/"),
  );
export const withinImageBudget = (items: readonly UploadedAttachment[]) =>
  items.reduce((n, item) => n + (item.mimeType ? item.size : 0), 0) <=
  20 * 1024 * 1024;
export const uploadListSchema = z
  .array(uploadedAttachmentSchema)
  .max(MAX_UPLOAD_FILES)
  .refine(withinImageBudget)
  .refine(
    (items) =>
      new Set(items.map((item) => item.id.toLowerCase())).size === items.length,
  );
export type UploadedAttachment = z.infer<typeof uploadedAttachmentSchema>;
export type UploadResult = {
  received: number;
  attachment?: UploadedAttachment;
};
