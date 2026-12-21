module.exports=async({js,open,close,shot,click,button,drag,type,until,resize,keyboard,send,test,save,wait,companion})=>{
 const file=companion?'companion':'layout',aside="$('.pr-root aside')",note=i=>"all('aside article').map(a=>a.querySelector('button'))["+i+"]"
 for(let i=0;i<6;i++){
 await (companion?drag([0,41,295],[0,71,259]):drag([0,31,246],[0,77,216]))
 await button('添加笔记');await type('N'+i);await button('保存')
 await until("all('aside article').length==="+(i+1))
 }
 await close();await resize(390,900);await open(file)
 const show=async()=>{if(await js(aside+'.hidden'))await click("$('.pr-sidebtn')");await wait(80)}
 await show();await button('笔记');await until("all('aside article').length===6")
 test('six-notes',await js("all('aside article p').map(p=>p.textContent)"),Array.from({length:6},(_,i)=>'N'+i))
 const active=()=>js("(()=>{const a=document.activeElement;return {element:a.tagName,cls:a.className,label:a.getAttribute('aria-label')||a.innerText?.slice(0,22),index:all('aside button').indexOf(a),inside:!!a.closest('aside')}})()")
 const key=async(k='Tab',modifiers=0)=>{for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:k,code:k,modifiers,windowsVirtualKeyCode:k==='Tab'?9:13});await wait(16)}
 const path=[],backfocus=async i=>{
 await show();await click(note(i));await until("$('.pr-flash')");await click("$('.pr-return')");await wait(130)
 test('return-'+i,await js('document.activeElement==='+note(i)),true)
 }
 await js("window.bg=[];for(const el of all('.pr-view,.pr-root header'))for(const t of ['keydown','pointerdown','click'])el.addEventListener(t,e=>bg.push([e.type,e.key,e.target.tagName,e.target.className?.toString(),e.detail]),true);true")
 for(const i of [0,3,5]){
 for(const mod of [0,8]){
 await backfocus(i);await js("bg.length=0")
 const trail=[]
 for(let n=1;n<=16;n++){await key('Tab',mod);trail.push({n,...await active()})}
 const outside=trail.filter(t=>!t.inside),bg=await js('bg')
 path.push({i,mod,trail,bg});save('paths',path)
 test('limit-'+i+'-'+mod,[outside.length,new Set(trail.map(t=>t.index)).size,bg.length],[0,Math.min(16,await js("all('aside button:not(:disabled)').length")),0])
 await js("$('.pr-root aside button').focus()");await keyboard('Escape');await wait(100)
 test('esc-'+i+'-'+mod,await js("document.activeElement===$('.pr-sidebtn')"),true)
 }
 }
 await show();await click("$('aside [aria-label=收起]')");await wait(100)
 test('close-button',await js("document.activeElement===$('.pr-sidebtn')"),true)
 await show();await js('bg.length=0')
 for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x:12,y:18,button:'left',clickCount:1})
 await wait(120);test('pointer',await js("[bg.length,$('aside').hidden,document.activeElement===$('.pr-sidebtn')]"),[0,true,true])
 await show();await click(note(0));await until("$('.pr-return')");await show();await button('Chat');await keyboard('Escape');await click("$('.pr-return')");await wait(140)
 test('unmounted',await js("document.activeElement===$('aside button[aria-pressed=true]')"),true)
 await resize(1280,900)
 await js("$('.pr-scroll').focus()");await key('Tab',8)
 test('wide',await js("[!!document.activeElement.closest('.pr-bar'),$('.pr-view').inert,$('aside').hidden]"),[true,false,false])
 await resize(390,900);await show();await keyboard('Escape');await wait(100)
 await js("$('.pr-scroll').focus()");test('restored',await js("document.activeElement===$('.pr-scroll')"),true)
 await backfocus(0);await js('bg.length=0')
 for(let i=0;i<7;i++)await key()
 const start=await active()
 await key('Enter');await wait(200)
 const background=await js("bg.filter(e=>e[0]==='click')")
 save('activation',{start,background,closed:await js("!$('.pr-root')")})
 test('background-click',background.length,0)
 if(await js("!!$('.pr-root')")){await keyboard('Escape');await wait(120);await close()}
 test('library-focus',await js("document.activeElement?.dataset.testid"),'library-entry-'+file+'.pdf')
 await shot('library')
}