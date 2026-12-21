/// <reference types="vite/client" />

import type { DesktopApi } from '../shared/ipc'
import type { ProjectApi } from '@genoffice/project-store'

// The host already declares the optional Window.docsApi. Extend the legacy alias
// without declaring a second, incompatible Window property.
declare module '@shared/types' {
  interface IDocsAPI {
    readonly docxWriting: DesktopApi['docxWriting']
    onWritingReceipt: DesktopApi['onWritingReceipt']
  }
}

declare global {
  interface Window {
    desktop: DesktopApi
    projectApi: ProjectApi
  }
}

export {}
