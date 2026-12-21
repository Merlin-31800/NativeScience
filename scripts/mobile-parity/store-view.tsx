// Distinct module trees. The reference path never imports a production component.
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { lightTheme,darkTheme } from "@/styles/theme";
import { ChangedFilesTree } from "@/git/changed-files-tree";
import { FileHeader } from "@/git/file-header";
import { ComposerDiffStatPill } from "@/composer/diff-stat-pill";
import { ContextWindowMeter } from "@/components/context-window-meter";
import { ThemeContext,light,night } from "local/Theme";
import { DiffPill } from "local/paseo/DiffStat";
import { ReviewTree,DocumentTitle } from "local/paseo/ReviewRows";
import { ExpandableBadge } from "original-badge";
import { Eye, Pencil, SquareTerminal } from "lucide-react";
import { ActivityRow } from "local/paseo/ActivityRow";
import { UsageRing } from "local/paseo/Glyph";
const data = [
  ["packages/client/src/connection/reconnect-delay.test.ts",29,0,"A"],
  ["packages/client/src/connection/reconnect-delay.ts",18,0,"A"],
  ["packages/client/src/daemon-client.ts",19,11,"M"],
  ["CHANGELOG.md",6,0,"M"],
  ["docs/旧说明.md",0,8,"D"],
  ["docs/结果与复核.md",1312,15,"M"]
].map(([path,additions,deletions,status])=>({path,additions,deletions,isNew:status==="A",isDeleted:status==="D",status}));
const click = value=>window.events.push(value);
function Tree({source}){
  const [collapsed,fold]=useState([]);
  if(source)return <ChangedFilesTree files={data} mode={{}} onSelectFile={click}
      collapsedFolderPaths={collapsed} onCollapsedFolderPathsChange={fold}/>;
  const files=data.map(f=>({...f,area:"working"}));
  return <ReviewTree files={files} areas={{working:"工作区"}} stats={new Map(files.map(f=>[f,f]))} choose={file=>click(file.path)}/>;
}
function Fixture({source,kind,dark}){
  const t=dark?darkTheme:lightTheme;
  const colors=dark?night:light;
  const Pill=source?ComposerDiffStatPill:DiffPill;
  let body;
  if(kind==="tree")body=<Tree source={source}/>;
  if(kind==="header")body=data.map(file=>source?<FileHeader key={file.path} file={file} interactive={true} bodyVisible={true} onActivate={click}/>:<DocumentTitle key={file.path} {...file} expanded={true} onPress={()=>click(file.path)} onSingle={()=>click("single")}/>);
  if(kind==="pill")body=<View style={{flexDirection:"row",gap:8,alignItems:"center",padding:12}}>
    <Pill additions={72} deletions={11} onPress={()=>click("open")}/>
    <Pill additions={1312} deletions={0} onPress={()=>click("large")}/>
    {source?<ContextWindowMeter agentId="test" serverId="test" usedTokens={null} maxTokens={null} glyphSize={16}/>:<View style={{width:28,height:28,alignItems:"center",justifyContent:"center"}}><UsageRing track={colors.bubble} color={colors.muted}/></View>}
  </View>;
  if(kind==="tools")body=<View style={{paddingHorizontal:30}}>
    {[
      ["read","读取","data/observations.csv",Eye],
      ["edit","编辑","src/analysis.ts",Pencil],
      ["terminal","命令","npm run test",SquareTerminal],
      ["read","读取","packages/client/src/connection/reconnect-delay.test.ts",Eye]
    ].map(([icon,action,target,sourceIcon],i)=>source?
       <ExpandableBadge key={i} disableOuterSpacing={true} icon={sourceIcon}
           label={action} secondaryLabel={target} onToggle={()=>click(icon)}/>:
       <ActivityRow key={i} icon={icon} action={action} target={target}
           label={action} onPress={()=>click(icon)}/>)}
  </View>;
  const height={tools:128,tree:320,header:180,pill:56}[kind];
  return <ThemeContext.Provider value={{dark,colors}}><View testID="frame" style={{height,width:"100%",backgroundColor:t.colors.surface0}}>{body}</View></ThemeContext.Provider>
}
window.events=[];
const params=new URLSearchParams(location.search);
createRoot(document.getElementById("root")!).render(<Fixture source={params.has("source")} dark={params.has("dark")} kind={params.get("kind")} />);
