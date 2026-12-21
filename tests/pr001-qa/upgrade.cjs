const {q}=require('./seal.cjs'),f=require('fs'),p=require('path'),assert=require('assert/strict'),{sha}=require('./gold.cjs')
const filename='private-paper-v1',old='ui-Wl16oy',body='原文复核 · 2/2 (β)',raw='WEST0\nWEST1\nWEST2'
const snapshot='173799ad19839205f8c81e0b945c592b2062e53aa6935741e5f174e1855483f6'
const sums=root=>Object.fromEntries(f.readdirSync(root,{recursive:true}).filter(n=>/\.(jsonl|snapshot)$/.test(n)).map(n=>[p.basename(n),sha(f.readFileSync(p.join(root,n)))]))
function setup(user){
 const id=process.env.QA_RESUME||old
 assert.match(id,/^ui-\w+$/)
 const from=p.join(q,id,'user'),src=p.join(from,filename),dest=p.join(user,filename)
 const before=sums(src)
 assert.equal(before[snapshot+'.snapshot'],snapshot)
 assert.equal(before['8324294084606878043df15cd094a279a25018ffe6e56b9984dc3676bd93343d.jsonl'],'806a75fdd269b1df1c8ae52b7fac0f675f7cdda690c805469731a5095778d596')
 f.cpSync(src,dest,{recursive:true});assert.deepEqual(sums(dest),before)
 f.writeFileSync(p.join(user,'old.json'),JSON.stringify(before,null,2))
 for(const name of ['same','next'])f.copyFileSync(p.join(from,'library/next.pdf'),p.join(user,'library',name+'.pdf'))
}
module.exports=async({user,lib,open,close,js,click,button,until,drag,events,test,save,wait,shot,type})=>{
 const dir=p.join(user,filename),before=require(p.join(user,'old.json'))
 const notes=async name=>{await open(name);await button('笔记');await wait(350)}
 await notes('next')
 test('version',events.find(e=>e.op==='open').layout,'native3')
 test('doc',events.find(e=>e.op==='open').hash,'4e23d504c29f8a939a8cae4d79aba6bf3e06f35fa162ea9b006228682dd948c5')
 const history=()=>js("$('.pr-history').innerText")
 if(!process.env.QA_RESUME){
 await click("$('.pr-history summary')")
 const text=await history()
 save('before',{text,history:events.filter(e=>e.op==='listNotes').at(-1)})
 test('old-fields',[text.includes(raw),text.includes(body),text.includes('第 2 页')],[true,true,true])
 test('no-auto',[text.includes('f0d38b43-c'),events.some(e=>e.op==='resolve'),await js("!!$('.pr-flash')")],[true,false,false])
 await shot('old')
 for(const cancel of [true,false]){
 await js("$('.pr-scroll').scrollTop=500");await wait(200)
 await drag([1,37,684],[1,82,624],false,600,800)
 await button('使用当前选区重绑')
 await until("$('.pr-compose textarea')")
 if(cancel){
 await button('放弃');await wait(120)
 test('cancel',[sums(dir),events.filter(e=>e.op==='rebind').length],[before,0])
 }else{
 await type(body);await button('确认重绑并保存');await until("$('.pr-history article')")
 test('confirmed-once',events.filter(e=>e.op==='rebind'&&e.ok).length,1)
 }}
 }
 test('new-record',await js("all('.pr-history article').map(a=>[a.querySelector('pre').textContent,a.querySelector('p').textContent])"),[[raw,body]])
 await click("$('.pr-history article button')");await until("$('[data-page=\"1\"] .pr-flash')")
 test('jump',await js("all('.pr-flash').map(x=>x.closest('.pr-sheet').dataset.page)"),['1','1','1'])
 await shot('rebound');await close()
 await notes('same');test('same-bytes-other-entry',await js("all('aside article,aside details').length"),0);await close()
 f.copyFileSync(p.join(lib,'blind.pdf'),p.join(lib,'next.pdf'))
 await notes('next');test('changed-doc',[await js("all('aside article,.pr-flash').length"),events.filter(e=>e.op==='listNotes').at(-1).history.length],[0,2])
 await shot('changed');await close()
 f.copyFileSync(p.join(lib,'same.pdf'),p.join(lib,'next.pdf'))
 const after=sums(dir);save('after',after)
 test('old-preserved',Object.entries(before).every(([n,h])=>after[n]===h),true)
 test('single-new',Object.keys(after).length,4)
}
module.exports.setup=setup