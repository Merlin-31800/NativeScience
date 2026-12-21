const {contextBridge,ipcRenderer}=require('electron')
const call=n=>q=>ipcRenderer.invoke('qa',n,q)
contextBridge.exposeInMainWorld('desktop',{docxWriting:Object.fromEntries(['open','save','activate','status','recovery'].map(k=>[k,call(k)])),zipSave:call('zip'),getRecentFiles:async()=>[]})
