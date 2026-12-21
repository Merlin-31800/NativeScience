const {pdf,text}=require('./gold.cjs')
const visible=text(60,720,'Visible: 21 mg')
const secret=text(60,500,'Gain 777 mg')
const pages=['q\n'+text(60,500,'Gain 777 mg','7 Tr')+'Q\n',
 'q 5 5 20 20 re W n\n'+secret+'Q\n',
 secret+'q 1 g 52 460 330 80 re f Q\n',
 'q /Clear gs\n'+secret+'Q\n']
module.exports=pdf(pages.map(s=>[visible+s,'/Resources << /Font << /F 3 0 R >> /ExtGState << /Clear << /Type /ExtGState /ca 0 /CA 0 >> >> >>'])).toString('latin1')
// Replace the second duplicate resource key using a same-length PDF comment.
.replaceAll('/Resources << /Font << /F 3 0 R >> /XObject << /I 4 0 R >> >>',s=>' '.repeat(s.length))