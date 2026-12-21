const p=require('path'),f=require('fs'),{sha}=require('./gold.cjs'),assert=require('assert/strict')
const z=p.resolve('docs/product/PR-001/fixtures')
function read(name,h){const b=f.readFileSync(p.join(z,name));assert.equal(sha(b),h);return b}
const layout=read('layout.pdf','d08f650dce56ca6d9e6929949c1e57887a02b5501bd0ec8b8416cadbbe488485')
const expected=JSON.parse(read('expected.json','022580d0b0d59cb972c3050a86a00fef6d34c9b6f1775f3bb98fa2e070ae3049'))
const view=JSON.parse(read('ink.json','cf61bca48f3b7c444799e20ee242fc43da0c746c0964ccc232b90fda67100496')).views.find(v=>v.zoom===2&&v.rotation===90&&v.dpr===1)
const ref=expected.cases.find(x=>x.id==='return')
function measure(page,covered){
 let target=0,foreign=0,miss=0,over=0
 for(const line of expected.lines.filter(l=>l.page0===page)){
 const good=line.id===ref.order[page]
 for(const [y,x,r] of view.runs[line.id])for(let i=x;i<r;i++){
 const hit=covered(i+.5,y+.5)
 if(good){target++;if(!hit)miss++}else{foreign++;if(hit)over++}
 }}
 assert.ok(target>0&&foreign>0)
 return {target,foreign,miss,over}
}
function assess(bounds,on,off,width,height){
 return bounds.map(({x,y,w,h,flash},page)=>{
 assert.ok(x>=0&&y>=0&&x+w<=width+1&&y+h<=height+1,'incomplete screenshot')
 const scaleX=w/700,scaleY=h/800
 const metrics=measure(page,(i,j)=>{
 const k=4*(Math.floor(y+j*scaleY)*width+Math.floor(x+i*scaleX))
 return Math.max(...[0,1,2].map(c=>Math.abs(on[k+c]-off[k+c])))>=4
 })
 const cssError=Math.max(...flash.map((v,i)=>Math.abs(v-ref.cssRects[page][i]*(i%2?scaleY:scaleX))))
 return {...metrics,page,scaleX,scaleY,cssError}
 })
}
if(require.main===module)for(let n=0;n<=1;n++){
 const [l,t,r,b]=ref.cssRects[n],x=measure(n,(i,j)=>i>=l&&i<r&&j>=t&&j<b)
 assert.equal(x.miss+x.over,0);assert.equal(measure(n,()=>false).miss,x.target);assert.equal(measure(n,()=>true).over,x.foreign)
 console.log(n,x)
}
module.exports={expected,layout,assess,measure,ref}