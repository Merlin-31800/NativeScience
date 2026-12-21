const a=require('assert/strict'),p=require('path'),f=require('fs'),{q}=require('./seal.cjs'),{stamp}=require('./repeat4.cjs')
const id=process.env.QA_RESUME||'ui-HINckg';a.match(id,/^ui-\w+$/)
const base=p.join(q,id,'user'),old=p.join(base,'private-paper-v1'),raw=stamp(old),rows=require(p.join(base,'chains.json'))
module.exports=async({js,user,open,close,click,button,wait,until,test,events,save,shot})=>{
 const result=[]
 for(const doc of ['contrast','normal']){
 await open(doc);await button('笔记');await wait(420)
 const notes=rows.filter(x=>x.saved&&x.tag.startsWith(doc))
 test(doc+'-all',await js("all('.pr-history article').map(a=>[a.querySelector('p').textContent,a.querySelector('pre').textContent])"),notes.map(x=>[x.tag,x.raw]))
 for(const rev of [false,true]){
 const tag=[doc,61,183,rev].join('-'),mark=doc==='contrast',target=mark?'North〔中间内容已省略〕South':'North\n777\nSouth'
 const before=notes.find(x=>x.tag===tag)
 const article="all('.pr-history article').find(a=>a.querySelector('p').textContent==='"+tag+"')"
 const text=await js(article+".querySelector('pre').textContent");test(tag+'-quote',text,target)
 await click(article+".querySelector('button')")
 const count=mark?2:3
 await until("all('[data-page=\"6\"] .pr-flash').length==="+count);await wait(200)
 const snap=events.filter(x=>x.op==='resolve').at(-1)
 test(tag+'-resolve',[snap.raw,snap.fragments,snap.omissions||[]],[target,before.freeze.fragments,mark?[{beforeFragment:1}]:[]])
 result.push({tag,text,snap});save('resumed',result);await shot(tag);await wait(1250)
 }
 await close()
 }
 test('unchanged',[stamp(old),stamp(p.join(user,'private-paper-v1'))],[raw,raw])
}
module.exports.setup=user=>f.cpSync(old,p.join(user,'private-paper-v1'),{recursive:true})