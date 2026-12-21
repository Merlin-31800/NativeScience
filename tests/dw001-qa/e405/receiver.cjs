const {ipcRenderer:ipc}=require('electron')
let held
const reply=(m,result)=>ipc.send('docs:mcp-result',{requestId:m.requestId,ok:true,result})
ipc.on('docs:mcp-command',(_,m)=>{
 ipc.send('mx:seen',m.command,m.payload.requestId)
 if(m.command==='cancel_writing'){reply(m,'cancel');reply(held,'stopped')}
 else if(m.payload.requestId==='hold')held=m
 else reply(m,'normal')
})
ipc.send('docs:mcp-ready',{path:process.argv.find(s=>s.startsWith('--qa-file=')).slice(10)})
