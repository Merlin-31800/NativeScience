// Standard security handler R2, fixture writer only. Synthetic credentials.
const md5=(...items)=>{const h=require('crypto').createHash('md5');for(const x of items)h.update(x);return h.digest()}
function stream(k,b){
 const s=Array.from({length:256},(_,i)=>i)
 let j=0,i=0
 const step=n=>{j=(j+n)&255;[s[i],s[j]]=[s[j],s[i]]}
 for(;i<256;i++)step(s[i]+k[i%k.length])
 j=i=0
 return Buffer.from(Array.from(b,v=>{i=(i+1)&255;step(s[i]);return v^s[(s[i]+s[j])&255]}))
}
module.exports=copy=>{
 const pad=Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a','hex')
 const pw=s=>Buffer.concat([Buffer.from(s),pad]).subarray(0,32)
 const owner=stream(md5(pw('qa-owner')).subarray(0,5),pw('qa-reader')),file=md5('qa-paper')
 const perms=Buffer.alloc(4);perms.writeInt32LE(copy?-4:-20)
 const key=md5(pw('qa-reader'),owner,perms,file).subarray(0,5)
 return {id:file.toString('hex'),dict:'<< /Filter /Standard /V 1 /R 2 /P '+perms.readInt32LE()+' /O <'+owner.toString('hex')+'> /U <'+stream(key,pad).toString('hex')+'> >>',
 encode:(n,s)=>stream(md5(key,Buffer.from([n,0,0,0,0])).subarray(0,10),Buffer.from(s,'latin1')).toString('latin1')}
}