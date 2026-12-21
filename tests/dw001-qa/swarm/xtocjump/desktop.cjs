// Run after xtocjump/run.cjs. The function is injected into the isolated
// Electron harness. Every activation uses the desktop's native input path.
const { checkCachedToc } = require("../vdesk/run.cjs");
async function navigate() {
  const state = () => read(`(() => {
    const box=document.querySelector('.editor-scroll').getBoundingClientRect();
    const positions=selector=>Array.from(document.querySelectorAll(selector),el=>{
      // Check the heading text itself. Its paragraph margin and toggle can
      // extend above the viewport while all of the title remains visible.
      let b=el.getBoundingClientRect();
      if (el.matches('h1')) {
        const nodes=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
        while(nodes.nextNode()) {
          const t=nodes.currentNode;
          if(t.parentElement.closest('.doc-heading-fold-toggle') || !t.data.trim()) continue;
          const r=document.createRange();
          r.selectNodeContents(t);
          b=r.getBoundingClientRect();
          break;
        }
      }
      const content=el.cloneNode(true);
      content.querySelectorAll('.doc-heading-fold-toggle').forEach(button=>button.remove());
      return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),text:content.textContent,
        top:b.y-box.top,bottom:box.bottom-b.bottom,visible:b.y>=box.top && b.bottom<=box.bottom};
    });
    return {titles:positions('.doc-page .doc-toc-title'),pages:positions('.doc-page .doc-toc-page'),
      leaders:positions('.doc-page .doc-toc-dots'),back:positions('.doc-page a[href="#Contents"]'),
      heads:positions('.doc-page h1'),zoom:document.querySelector('.zoom-value').innerText};
  })()`);
  const activate = async (point,verify,label) => {
    assert(point?.visible,label+' target not visible '+JSON.stringify(point));
    const start=performance.now();
    for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({
      type,button:'left',modifiers:['control'],clickCount:1,x:point.x,y:point.y,
    });
    let view;
    for(let n=0;n<60;n++){
      await wait(60);
      view=await state();
      if(verify(view)){
        await wait(440);
        view=await state();
        if(verify(view))break;
      }
    }
    assert(verify(view),label+' landing '+JSON.stringify([view.heads,view.back,view.zoom]));
    await shot(label);
    records.push({label,elapsedIncludingSettleMs:performance.now()-start,view});
    fs.writeFileSync(p.join(root,'toc-jumps.json'),JSON.stringify(records,null,2));
    return view;
  };
  let view=await state();
  const records=[{label:'open',view}];
  assert.equal(view.titles.length,4);
  assert.equal(view.titles[1].text,view.titles[2].text);
  assert.deepEqual(view.pages.map(e=>e.text),['2','3','4','5']);
  await shot('contents');
  for (const [part,index] of [['titles',2],['pages',1],['leaders',3],['titles',0]]) {
    if (index===3) {
      for(let i=0;i<2;i++)await click('input.zoom-slider + .zoom-btn');
      await read("document.querySelector('.editor-scroll').scrollTo(0,0)");
      await wait(350);
      view=await state();
      assert.equal(view.zoom,'120%');
    }
    view=await activate(view[part][index], s=>s.heads[index]?.visible && s.back[index]?.visible,
      'jump'+index);
    assert.equal(view.heads[index].text.trim(),view.titles[index].text.trim());
    view=await activate(view.back[index], s=>s.titles.every(t=>t.visible),'back'+index);
  }
  const end=await record('afterNavigation');
  assert(!end.dirty && end.hash===cold.hash && !end.undo);
}
checkCachedToc(process.argv[2],navigate).then(dir=>console.log('verified',dir)).catch(e=>{
  console.error(e); process.exitCode=1;
});