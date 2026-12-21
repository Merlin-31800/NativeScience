export type ComposerAttachment =
  | {
      id: string
      type: 'image'
      name: string
      size: number
      previewUrl: string
      mimeType?: string
      /** Durable inline snapshot restored from session history. */
      dataUrl?: string
      file?: File
      path?: string
    }
  | {
      id: string
      type: 'file'
      name: string
      size: number
      ext: string
      file?: File
      path?: string
      textContent?: string
    }
  | {
      id: string
      type: 'snippet'
      name: string
      language?: string
      lineCount: number
      charCount: number
      content: string
    }

export function formatAttachmentSize(bytes: number): string {
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
