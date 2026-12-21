// Verify the upstream store revision using the actual TSX and a web host for native dependencies.
const fs=require("node:fs"),path=require("node:path"),build=require("esbuild").build;
const {chromium}=require("playwright-core");
const {PNG}=require("../../node_modules/playwright-core/lib/utilsBundle.js");
const root=path.resolve(__dirname,"../.."),ref=path.resolve(root,"../../reference/paseo-store-source/packages/app/src"),
 mod=path.join(root,"apps/mobile/node_modules"),out=path.join(root,".tmp/parity/store-tests");
fs.mkdirSync(out,{recursive:true});
// Extract the unmodified badge, its style declarations and helper functions.
// The surrounding message module would otherwise load the native runtime.
const message=fs.readFileSync(path.join(ref,"components/message.tsx"),"utf8");
function section(from,to){
  const start=message.indexOf(from),end=message.indexOf(to,start);
  if(start<0||end<=start)throw Error("missing source "+from);
  return message.slice(start,end);
}
const badge=`import React,{memo,useMemo,useState,useCallback,useRef,useEffect} from "react";
import {View,Text,Pressable} from "react-native";
import {StyleSheet,withUnistyles} from "react-native-unistyles";
import {ChevronRight} from "lucide-react";
import {useTranslation} from "react-i18next";
const ThemedChevronRightIcon=withUnistyles(ChevronRight);
const useDisableOuterSpacing=v=>v,inlineUnistylesStyle=v=>v,isWeb=true,isNative=false;
`+section("const foregroundColorMapping =", "const infoColorMapping =")
 +section("const expandableBadgeStylesheet =", "interface NativeExpandableBadgeShimmerProps")
 +section("interface ExpandableBadgeProps", "interface ToolCallProps");
const mocks={
 "original-badge":badge,
 "react-native-unistyles":`import React from "react";import {StyleSheet as rn} from "react-native";
 import {lightTheme,darkTheme} from "@/styles/theme";const t=new URLSearchParams(location.search).has("dark")?darkTheme:lightTheme;
 export const StyleSheet={...rn,create:fn=>rn.create(fn(t))};
 export function withUnistyles(C){return ({uniProps,...props})=><C {...props} {...uniProps?.(t)}/>}`,
 "react-i18next":"export const useTranslation=()=>({t:k=>k,i18n:{resolvedLanguage:'zh'}})",
 "react-native-svg":`import React from "react"; export const Circle="circle";export default "svg";
 export function SvgXml({xml,width,height}){return <img alt="" width={width} height={height} src={"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(xml)}/>}`,
 "lucide-react-native":`export {ChevronRight,SquarePlus,SquareMinus,SquareDot} from "lucide-react"`,
 "@/components/ui/context-menu":`import React from "react";import {Pressable} from "react-native";
 export const ContextMenu=({children})=>children;
 export const ContextMenuTrigger=({highlightStyle,...p})=><Pressable {...p}/>`,
 "@/components/ui/tooltip":"export const Tooltip=({children})=>children,TooltipTrigger=Tooltip,TooltipContent=()=>null",
 "@/components/ui/hover-card":"export const HoverCard=()=>null,HoverCardContent=HoverCard,HoverCardTrigger=HoverCard",
 "@/components/file-actions-menu":"export const FileActionsContextMenuContent=()=>null",
 "@/components/ui/scroll-view":'export {FlatList} from "react-native"',
 "@/attachments/use-workspace-file-drag-source":"export const useWorkspaceFileDragSource=()=>undefined",
 "@/composer/workspace-diff-stat":"export const useVisibleWorkspaceDiffStat=()=>null",
 "@/constants/layout":"export const useIsCompactFormFactor=()=>true",
 "@/constants/platform":"export const isWeb=true,isNative=false",
 "@/usage":"export const useHostReportsUsage=()=>false",
 "./context-window-sheet":"export const ContextWindowSheet=()=>null",
 "./context-window-details":"export const ContextWindowDetails=()=>null"
};
async function main(){
 const code=await build({entryPoints:[path.join(__dirname,"store-view.tsx")],bundle:true,write:false,
  jsx:"automatic",platform:"browser",target:"es2022",logLevel:"silent",
  define:{"process.env.NODE_ENV":'"production"',__DEV__:"false"},
  nodePaths:[mod],alias:{"@":ref,local:path.join(root,"apps/mobile/src"),"react-native":path.join(mod,"react-native-web"),react:path.join(mod,"react"),"react-dom":path.join(mod,"react-dom"),"@getpaseo/highlight":path.join(mod,"@getpaseo/highlight")},
  plugins:[{name:"native-host",setup(b){
   b.onResolve({filter:/.*/},a=>Object.hasOwn(mocks,a.path)?{path:a.path,namespace:"bridge"}:undefined);
   b.onLoad({filter:/.*/,namespace:"bridge"},a=>({contents:mocks[a.path],loader:"tsx",resolveDir:root}))
  }}]});
 const browser=await chromium.launch({channel:"msedge",headless:true});
 const entries=[];
 try{
 const page=await browser.newPage({viewport:{width:390,height:844}});
 page.on("pageerror",e=>console.log(e.message.slice(0,220)));
 await page.route("**/*",r=>r.fulfill({contentType:"text/html",body:'<!doctype html><html lang="zh"><body style="margin:0"><div id="root"></div></body></html>'}));
 page.setDefaultTimeout(4000);
 for(const w of [390,320,430])for(const dark of [true,false])for(const kind of ["tree","header","pill","tools"]){
   const name=w+(dark?"d":"l")+"-"+kind;
   await page.setViewportSize({width:w,height:844});
   const shots=[],events=[];
   for(const side of [0,1]){
     await page.goto("http://local.test/?kind="+kind+(dark?"&dark":"")+(side?"":"&source"));
     await page.addScriptTag({content:code.outputFiles[0].text});
     await page.mouse.move(w-2,580);
     const frame=page.getByTestId("frame");
     if(kind==="tree")await page.getByText("CHANGELOG.md",{exact:true}).waitFor();
     await page.evaluate(async()=>{await document.fonts.ready;await Promise.all([...document.images].map(i=>i.decode()))});
     await page.waitForTimeout(60);
     const snap=async(suffix)=>{const id=name+suffix+"-"+side+".png";let img=await frame.screenshot({path:path.join(out,id)});return PNG.sync.read(img)};
     let pics=[await snap("")];
     if(kind==="tools"){
       await page.mouse.move(62,16);
       await page.mouse.down();
       await page.waitForTimeout(140);
       pics.push(await snap("-press"));
       await page.mouse.up();
       await page.mouse.move(w-2,580);
       await page.waitForTimeout(140);
       pics.push(await snap("-release"));
     }else if(kind==="tree"){
       const dir=page.getByText("packages/client/src",{exact:true});
       await dir.click();await page.mouse.move(2,590);await page.getByText("daemon-client.ts",{exact:true}).waitFor({state:"hidden"});pics.push(await snap("-fold"));
       await dir.click();await page.getByText("daemon-client.ts",{exact:true}).click();
     } else if(kind==="header")await page.getByText("daemon-client.ts",{exact:true}).click();
     else await page.getByText("+72",{exact:true}).click();
     shots.push(pics);events.push(await page.evaluate(()=>window.events));
   }
   for(let n=0;n<shots[0].length;n++){
      let a=shots[0][n],b=shots[1][n],diff=0;
      if(a.width!==b.width||a.height!==b.height)throw Error(name+" dimensions");
      for(let j=0;j<a.data.length;j+=4)if(a.data.readUInt32LE(j)!==b.data.readUInt32LE(j))diff++;
      const entry={name:name+(kind==="tools"?["","-press","-release"][n]:(n?"-fold":"")),pixels:diff,width:a.width,height:a.height,events};entries.push(entry);
      console.log(entry.name,diff,JSON.stringify(events));
   }
 }
 }finally{await browser.close()}
 fs.writeFileSync(path.join(out,"results.json"),JSON.stringify(entries));
 if(entries.some(e=>e.pixels||e.events.some(l=>l.length!==1)||e.events[0][0]!==e.events[1][0]))process.exitCode=1
}
main().catch(e=>{console.error(e.message.slice(0,1050));process.exitCode=1});
