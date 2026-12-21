module.exports=async({open,close,loadedPage,js,drag,button,click,shot,until,save,events,test,wait,preview})=>{
 await open('layout')
 const ink=await js('('+function(){
 const img=document.querySelector('[data-page="0"] img'),canvas=document.createElement('canvas')
 canvas.width=img.naturalWidth;canvas.height=img.naturalHeight
 const c=canvas.getContext('2d');c.drawImage(img,0,0)
 const w=canvas.width,h=canvas.height,data=c.getImageData(0,0,w,h).data
 let xs=[]
 for(let y=Math.ceil(97*h/350);y<Math.floor(113*h/350);y++)
 for(let x=Math.ceil(278*w/400);x<Math.floor(288*w/400);x++)if(data[4*(y*w+x)]<128)xs.push((x+.5)*400/w)
 return {w,h,first:Math.min(...xs),last:Math.max(...xs),count:xs.length}
 }+')()')
 await button('锁栏')
 const observed={ink,drags:[]}
 for(const x of [275,286]){
 await drag([0,31,245],[0,x,245])
 const last=events.filter(e=>e.op==='freeze').at(-1),raw=await preview()
 const offset=Math.round((x-230)/9.6)
 observed.drags.push({x,offset,parts:last.parts,raw})
 test('point-'+x,[last.parts[0].to.offset,raw],[offset,'LEFT1\nLEFT2\nENDONE\n'+'RIGHT1'.slice(0,offset)])
 await shot('point-'+x)
 }
 save('endpoint',observed)
 await close()
 await open('visibility')
 for(const [n,key] of ['7Tr','clip','occluded','alpha0'].entries()){
 await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')");await loadedPage(n);await wait(260)
 await drag([n,66,505],[n,66,505],false,600,800)
 const raw=await preview(),blocks=events.filter(e=>e.ok&&e.op==='getPage'&&e.page===n).at(-1).blocks
 test(key+' visible',blocks.some(b=>b[0]==='Visible: 21 mg'),true)
 test(key+' invisible',[!!raw,blocks.some(b=>b[0]==='Gain 777 mg')],[false,false])
 if(raw==='Gain 777 mg'){
 await click("$('.pr-preview .pr-primary')");await button('发送');await wait(220)
 test(key+' no cite',events.filter(e=>e.op==='ask').at(-1).facts.length,0)
 }
 await shot(key)
 }
 await button('整篇速读');await wait(500)
 const last=events.filter(e=>e.op==='ask').at(-1)
 test('summary-visible',last.facts.some(t=>t.text==='Visible: 21 mg'),true)
 test('summary-invisible',last.facts.filter(t=>t.text==='Gain 777 mg').length,0)
 await shot('summary')
 await close()
}