const {loadImage,createCanvas}=require('@napi-rs/canvas'),p=require('path'),f=require('fs'),{sha}=require('./gold.cjs'),a=require('assert/strict')
const q=p.resolve('.tmp/pr001-qa')
async function run(){
 const checks=[]
 for(const root of [p.resolve('.tmp/pr001-front-9db7d541/test49'),p.join(q,'p8gOPkV/u')]){
 const log=require(p.join(root,'run.json'))
 for(const {i,rect:[x,y]} of log.filter(e=>e.name==='stress')){
 const bytes=f.readFileSync(p.join(root,'same-color-'+i+'.png')),img=await loadImage(bytes)
 const ctx=createCanvas(img.width,img.height).getContext('2d');ctx.drawImage(img,0,0)
 const diff=(x,y,w,h,bg)=>ctx.getImageData(Math.round(x),Math.round(y),w,h).data.filter((v,j)=>j%4!==3&&v!==bg).length
 const target=diff(x-18,y-12,76,24,i?0:255)
 checks.push({root,i,x,y,width:img.width,height:img.height,sha:sha(bytes),target,channels:76*24*3})
 }
 }
 console.log(checks.map(x=>[x.i,x.sha.slice(0,12),x.width,x.target,x.channels]))
 const dest=p.join(q,'pixels4-'+Date.now()+'.json')
 console.log(dest);f.writeFileSync(dest,JSON.stringify(checks,null,2));a.ok(checks.length===4&&checks.every(c=>c.target===0))
}
run().catch(e=>{console.error(e);process.exitCode=1})