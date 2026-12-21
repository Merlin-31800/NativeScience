const {pdf,text}=require('./gold.cjs')
const t=(x,y,s)=>text(x,y,s),page1=t(40,291,'FIR1')+t(235,291,'ELM1')+t(40,255,'FIR2')+t(235,255,'ELM2')+
 [125,159,193].map(y=>'25 '+y+' m 355 '+y+' l S\n').join('')+[25,190,355].map(x=>x+' 125 m '+x+' 193 l S\n').join('')+
 t(40,171,'K7')+t(230,171,'N9')+t(40,138,'K8')+t(230,138,'N0')+t(40,53,'EXIT')
const page2=t(40,295,'OPEN')+t(240,295,'GUARD')
const data=pdf([[page1],[page2]])
// A new self-authored pair with matching media geometry, independent of layout.pdf.
const bytes=Buffer.from(data.toString('latin1').replaceAll('600 800','400 350'),'latin1')
const pairs=[['columns',[0,41,295],[0,71,259],'FIR1\nFIR2'],['first-column',[0,44,175],[0,56,142],'K7\nK8'],['cross',[0,41,57],[1,79,299],'EXIT\nOPEN']]
const cases=pairs.map(([id,a,b,raw])=>({id,a,b,raw,kind:'range'}))
module.exports={bytes,cases}