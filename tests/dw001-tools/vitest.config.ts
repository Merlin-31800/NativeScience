import {resolve} from 'node:path'
import {defineConfig} from 'vitest/config'
const root=resolve(__dirname,'../..')
export default defineConfig({
 root, cacheDir: resolve(process.env.DW_TOOLS_DIR!, 'cache'),
 test:{include:['tests/dw001-tools/*.spec.ts'],environment:'node',testTimeout:20000},
 resolve:{alias:Object.fromEntries(['shared','main','packages/docx-engine','packages/font-metrics','packages/i18n','packages/ui','packages/electron-utils','packages/agent-core','packages/ai-provider'].map(s=>['@'+s.replace('packages/','genoffice/'),resolve(root,'src',s)]))}
})
