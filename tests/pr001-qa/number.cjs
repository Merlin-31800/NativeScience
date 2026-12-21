const {measure,expected,ref}=require('./mask.cjs')
module.exports=async({js,open,close,shot,click,button,drag,until,loadedPage,resize,test,save,events,wait,keyboard})=>{
 await open('layout');await loadedPage(1)
 await drag([0,31,29],[1,106,315]);await button('放入 Chat');await button('发送')
 await until("all('.pr-ref').length===2")
 await click("$('[aria-label=顺时针旋转]')")
 for(let i=0;i<4;i++)await click("$('[aria-label=放大]')")
 await resize(390,1100)
 const width=await js("$('.pr-scroll').clientWidth")
 await resize(390+378-width,1100)
 await until("$('.pr-sheet img')?.naturalWidth===700")
 const results=[]
 for(let i=0;i<2;i++){
 await click("$('.pr-sidebtn')");await click("all('.pr-ref')["+i+"]")
 await until("$('.pr-flash')?.closest('.pr-sheet').dataset.page==='"+i+"'")
 await wait(150)
 const v=await js('('+function(){
 const e=document.querySelector('.pr-flash'),s=e.closest('.pr-sheet'),b=e.getBoundingClientRect(),r=s.getBoundingClientRect(),img=s.querySelector('img'),cv=document.createElement('canvas')
 cv.width=img.naturalWidth;cv.height=img.naturalHeight
 const c=cv.getContext('2d');c.drawImage(img,0,0);const data=c.getImageData(0,0,cv.width,cv.height).data,ink=[]
 for(let k=0;k<data.length;k+=4)if(data[k]+data[k+1]+data[k+2]<=384)ink.push(k/4)
 return {ink,width:r.width,height:r.height,rect:[b.left-r.left,b.top-r.top,b.right-r.left,b.bottom-r.top],visible:b.left>=0&&b.right<=innerWidth&&b.bottom<=innerHeight&&b.top>=0,style:getComputedStyle(e).outlineStyle}
 }+')()')
 const {ink,rect,...info}=v
 await shot('number-'+i)
 test('page-'+i,[v.width,v.height,v.visible,v.style],[700,800,true,'dashed'])
 const covers=(x,y)=>x>=rect[0]&&x<rect[2]&&y>=rect[1]&&y<rect[3]
 const mask=measure(i,covers),actual={target:0,foreign:0,miss:0,over:0}
 for(const l of expected.lines.filter(l=>l.page0===i)){
 const [x,y,r,t]=l.inkZone
 for(const n of ink){
 const a=n%700+.5,b=Math.floor(n/700)+.5
 if(a<2*y||a>=2*t||b<2*x||b>=2*r)continue
 if(l.id===ref.order[i]){actual.target++;if(!covers(a,b))actual.miss++}else{actual.foreign++;if(covers(a,b))actual.over++}
 }}
 const error=Math.max(...rect.map((n,j)=>Math.abs(n-ref.cssRects[i][j])))
 results.push({i,rect,error,mask,actual,...info});save('counts',results)
 test('ink-'+i,[error<=1,actual.target>0,actual.foreign>0,actual.miss,actual.over,mask.miss,mask.over],[true,true,true,0,0,0,0])
 const fade=[]
 for(const t of [1000,430,500]){await wait(t);fade.push(await js("$('.pr-flash')?Number(getComputedStyle($('.pr-flash')).opacity):null"))}
 results[i].opacity=fade;save('counts',results)
 test('fade-'+i,fade[0]===1&&fade[1]<1&&fade[1]>0&&fade[2]===null,true)
 await click("$('.pr-return')");await wait(150);test('return-'+i,await js("document.activeElement===all('.pr-ref')["+i+"]"),true)
 await keyboard('Escape');await wait(120)
 }
 await close()
}