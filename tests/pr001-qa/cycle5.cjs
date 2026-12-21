const {app}=require('electron')
module.exports=async({wc,js,open,close,wait,events,test,shot,save,loadedPage,resize,send})=>{
 const mem=[],rounds=[]
 await resize(1280,860)
 await js('('+function(){
 const s=window.tally={decodes:0,releases:0,created:0,revoked:0,duplicate:0}
 const bits=new WeakSet(),urls=new Set(),orig=window.createImageBitmap,release=ImageBitmap.prototype.close,make=URL.createObjectURL,drop=URL.revokeObjectURL
 window.createImageBitmap=async function(...args){const b=await orig.apply(this,args);s.decodes++;bits.add(b);return b}
 ImageBitmap.prototype.close=function(){if(bits.delete(this))s.releases++;else s.duplicate++;return release.call(this)}
 URL.createObjectURL=function(x){const url=make.call(this,x);if(x.type==='image/png'){urls.add(url);s.created++}return url}
 URL.revokeObjectURL=function(x){if(urls.delete(x))s.revoked++;return drop.call(this,x)}
 }+')()')
 const sample=()=>{const m=app.getAppMetrics().find(m=>m.pid===wc.getOSProcessId())
 mem.push({at:performance.now(),main:process.memoryUsage().rss/1048576,renderer:m.memory.workingSetSize/1024,rendererPeak:m.memory.peakWorkingSetSize/1024})}
 const interval=setInterval(sample,60)
 try{
 const read=n=>js('('+function(n){
 const img=document.querySelector('[data-page="'+n+'"] img'),cv=document.createElement('canvas')
 cv.width=img.naturalWidth;cv.height=img.naturalHeight
 const c=cv.getContext('2d');c.drawImage(img,0,0)
 const r=img.getBoundingClientRect()
 return {w:cv.width,h:cv.height,top:r.top,bottom:r.bottom,ink:c.getImageData(0,0,cv.width,cv.height).data.filter((v,j)=>j%4===0&&v<150).length}
 }+')('+n+')')
 sample()
 for(let i=1;i<=20;i++){
 const start=events.length;await open('layout')
 const first=await read(0)
 await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:560,y:460,deltaY:740,deltaX:0})
 await loadedPage(1);await wait(240)
 const second=await read(1)
 if(i===1||i===20)await shot('scroll-'+i)
 await close();await wait(180);sample()
 const tally=await js('window.tally')
 const calls=events.slice(start).filter(e=>e.op==='close'&&e.ok).length
 test('render-'+i,[first.ink>0&&first.top<200,second.ink>0&&second.top<800&&second.bottom>85,calls],[true,true,1])
 test('release-'+i,[tally.decodes>0,tally.decodes-tally.releases,tally.created-tally.revoked,tally.duplicate],[true,0,0,0])
 rounds.push({i,first,second,tally,after:mem.at(-1)})
 save('cycles',rounds)
 }
 await wait(3000);sample()
 }finally{clearInterval(interval);save('working-set',mem)}
}