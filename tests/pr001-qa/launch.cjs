const f=require('fs'),p=require('path'),{spawnSync}=require('child_process')
const q=p.resolve('.tmp/pr001-qa'),dir=f.mkdtempSync(p.join(q,'ipc-'))
const env={...process.env,TEMP:dir,TMP:dir,APPDATA:dir,LOCALAPPDATA:dir,USERPROFILE:dir}
delete env.ELECTRON_RUN_AS_NODE
const x=spawnSync(process.execPath,['--user-data-dir='+dir,'--disable-background-networking','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',p.resolve(__dirname,'ipc.cjs')],{windowsHide:true,env,encoding:'utf8',timeout:45000})
console.log(dir,x.status,x.error,x.stdout,x.stderr)
f.writeFileSync(p.join(dir,'process.json'),JSON.stringify(x))
process.exitCode=x.status??1