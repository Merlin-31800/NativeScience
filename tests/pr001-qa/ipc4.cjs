const id=require('crypto').randomUUID
function api(js){
 const call=(op,data={},scope={generation:0,revision:''})=>js('window.electronAPI.paperReader.invoke('+JSON.stringify({version:1,requestId:id(),op,...scope,...data})+')')
 const connect=async(name,pass)=>{
 const g=await call('authorize',{entry:name+'.pdf'})
 const opened=await call('open',{grant:g.result.grant,password:pass})
 const {handle,generation,revision}=opened.result
 const c=(op,data)=>call(op,data,{handle,generation,revision})
 c.doc=opened.result
 return c
 }
 return {call,connect}
}
module.exports=async({js,user,save,copies,test,send})=>{
 const connect=async name=>{
 const c=await api(js).connect(name)
 return async(op,d)=>{
 if(op==='copy'){
 if(!copies.length)test('no-activation',(await c(op,d)).error?.code,'INVALID')
 for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x:1,y:1,button:'left',clickCount:1})
 }
 return c(op,d)
 }}
 return require('./ink4.cjs').suite({run:user,connect,copyLog:copies,test,save})
}
module.exports.api=api