require('./guard.cjs')
  const pending = new Map()
  const post = msg => process.parentPort.postMessage({...msg,hostEpoch:process.env.NEXUS_HOST_EPOCH})
  process.parentPort.on('message',({data:m})=>{
    if (m.type==='response') {
      const requestId=pending.get(m.requestId)
      pending.delete(m.requestId)
      post({type:'response',requestId,result:m})
    } else if (m.method==='probe') {
      const {transport,params,method}=m.params
      pending.set(transport,m.requestId)
      post({type:'request',protocolVersion:1,requestId:transport,method,params})
    } else post({type:'response',requestId:m.requestId,result:true})
  })
