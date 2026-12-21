const f=require('fs'),p=require('path'),a=require('assert/strict'),os=require('os'),crypto=require('crypto'),{app,nativeImage}=require('electron')
const d=p.resolve('.tmp/pr001-long-load'),v=p.join(d,'verify-20261219-035855-926'),filename='interference.pdf'
const hash=file=>{const h=crypto.createHash('sha256'),b=Buffer.alloc(512*1024),fd=f.openSync(file,'r');try{for(;;){const n=f.readSync(fd,b,0,b.length,null);if(!n)break;h.update(b.subarray(0,n))}}finally{f.closeSync(fd)}return h.digest('hex')}
const expected=require(p.join(d,'expected.json')),images=require(p.join(d,'images.json')),manifest=require(p.join(d,'manifest.json')),validated=require(p.join(v,'validated.json'))
const sha='f40985fd9aada811f6a3c1599ef790c554e99a95b508dac8b1e70cc2ee28ecba'
const now=()=>performance.now(),trace=[],rows=[],metrics=[],worker=[]
const ink=(buf,i)=>{
 const image=nativeImage.createFromBuffer(buf),bg=nativeImage.createFromPath(p.join(v,i+'.png'))
 a.deepEqual(image.getSize(),{width:600,height:800})
 const data=image.toBitmap(),ref=bg.toBitmap()
 const pt=expected.pages[i-1],samples=[...pt.lines,...pt.cells]
 const measure=(x,y,w,h)=>{let count=0;for(let yy=y;yy<y+h;yy++)for(let xx=x;xx<x+w;xx++)if(data[(yy*600+xx)*4+2]<190)count++;return count}
 const counts=samples.map(t=>measure(t.x,800-t.y-14,t.pt*(t.text.length+1),18))
 const grid=[...expected.gridX.map(x=>measure(x-1,579,2,106)),...expected.gridY.map(y=>measure(51,799-y,478,2))]
 const rgb=Buffer.alloc(480*241*3);let pos=0
 for(let y=259;y<500;y++)for(let x=50;x<530;x++)for(let j=2;j>=0;j--)rgb[pos++]=data[(600*y+x)*4+j]
 return {counts,grid,same:ref.equals(data),image:crypto.createHash('sha256').update(rgb).digest('hex'),png:crypto.createHash('sha256').update(buf).digest('hex')}
}

a.equal(manifest.bytes,104707108);a.equal(expected.seed,20261219);a.equal(validated.sha,sha)
a.equal(hash(p.join(d,'manifest.json')),'2f1196342e8b17cad143024940a60b194296c4fa51ec134e2c0f97691997f116')
a.equal(hash(p.join(v,'validated.json')),'b49488c57bb83687eff3be751309c6f9cced173044f96a4322ab4b721f1e637f')
for(const n of ['expected.json','images.json'])a.equal(hash(p.join(d,n)),manifest.files[n])
a.deepEqual(images,validated.all.map(s=>s.digest))
for(const i of [1,150,300])a.equal(hash(p.join(v,i+'.png')),validated.all[i-1].png)
module.exports={expected,images,ink}
