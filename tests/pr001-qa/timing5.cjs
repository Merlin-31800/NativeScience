const {app}=require('electron')
module.exports=async({wc,js,click,close,wait,test,shot,save,resize,loadedPage})=>{
 await resize(1280,860)
 const report={platform:process.platform,versions:process.versions,features:app.getGPUFeatureStatus(),start:new Date().toISOString(),rounds:[]}
 for(let i=0;i<6;i++){
 await js('('+function(){
 const t=window.timing={}
 window.addEventListener('dblclick',()=>{t.start=performance.now()},{capture:true,once:true})
 const handle=e=>{
 if(!e.target.matches?.('[data-page="0"] img'))return
 document.removeEventListener('load',handle,true)
 t.load=performance.now()-t.start
 requestAnimationFrame(()=>requestAnimationFrame(()=>{t.raf=performance.now()-t.start}))
 }
 document.addEventListener('load',handle,true)
 }+')()')
 const t0=performance.now()
 await click("$('[data-testid=\"library-entry-layout.pdf\"]')",2);await loadedPage(0)
 for(let k=0;k<75&&!await js("window.timing.raf");k++)await wait(10)
 const state=await js("(()=>{const a=$('[data-page=\"0\"] img'),b=a.getBoundingClientRect();return {...window.timing,x:Math.ceil(b.x)+4,y:Math.ceil(b.y)+4,width:Math.floor(b.width)-8,height:Math.floor(b.height)-8,naturalWidth:a.naturalWidth}})()")
 const image=await shot('first-'+i),wall=performance.now()-t0
 const {x,y,width,height}=state
 const pix=image.crop({x,y,width,height}).toBitmap()
 let dark=0;for(let j=0;j<pix.length;j+=4)if(pix[j]<150&&pix[j+1]<150&&pix[j+2]<150)dark++
 const ws=app.getAppMetrics().find(m=>m.pid===wc.getOSProcessId()).memory.workingSetSize/1024
 test('first-'+i,[state.raf>=state.load&&state.load>0,state.naturalWidth,dark>1000],[true,762,true])
 report.rounds.push({...state,wall,dark,ws});save('timing',report);await close()
 }
}
