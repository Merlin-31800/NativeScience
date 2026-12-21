// Adapted from getpaseo/paseo 460ba8e (Apache 2.0, see LICENSE).
// git/{file-header,diff-folder-row}.tsx and components/tree-primitives.tsx.
// Preserve the full area + path identity as a staged and working file can coexist.
import React, { useState } from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import { themedStyles } from "../Theme";
import { DiffStat, ChangeStatus, type Counts } from "./DiffStat";
import { FileIcon, Glyph } from "./Glyph";
import type { GitArea, GitChange } from "../../../../src/shared/remoteGit";
import { buildDiffTree, compressSingleChildChains, flattenDiffTree } from "./diff-tree";

type Props = Counts & {
  name: string; depth: number; label: string; onPress(): void;
  folder?: boolean; expanded?: boolean; selected?: boolean;
  disabled?: boolean; status?: string; area?: string; testID?: string;
};

export function ReviewRow({name, depth, label, onPress, folder, expanded, selected, disabled, status, area, additions, deletions, testID}: Props) {
  const s=useStyles();
  const [hover, setHover]=useState(false);
  const inset=12+12*Math.min(depth, 10);
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{selected, expanded, disabled}}
      disabled={disabled} onPress={onPress}
      onHoverIn={()=>setHover(true)} onHoverOut={()=>setHover(false)}
      style={({pressed})=>[s.row, {paddingLeft:inset}, (pressed || hover || selected) && s.active]}>
      <View style={s.left}>
        {folder ? <View style={expanded ? s.down : undefined}>
          <Glyph name="chevron-right" color={s.chevron.color} />
        </View> : <FileIcon fileName={name} />}
        <Text style={[s.name,hover && s.hover]} numberOfLines={1}>{name}</Text>
      </View>
      <View style={s.right}>
        {area && <Text numberOfLines={1} style={s.area}>{area}</Text>}
        <DiffStat additions={additions} deletions={deletions} />
        {status && <ChangeStatus status={status}/>}
      </View>
    </Pressable>
  );
}

export function DocumentTitle({path, additions, deletions, status, label, onPress, onSingle, testID, singleID, singleLabel, expanded, disabled}: Counts & {
  path:string; status:string; label:string; onPress():void; onSingle():void;
  testID:string; singleID:string; singleLabel:string; expanded:boolean; disabled:boolean;
}) {
  const s=useStyles();
  const i=path.lastIndexOf("/");
  return (
    <View style={s.document}>
      <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label}
        accessibilityState={{expanded}} onPress={onPress}
        style={({pressed})=>[s.main, pressed && s.active]}>
        <View style={s.fileLabel}>
          <Text style={[s.name,s.hover]} numberOfLines={1}>{path.slice(i+1)}</Text>
          <Text style={s.directory} numberOfLines={1}>{i<0?"":" "+path.slice(0,i)}</Text>
        </View>
        <DiffStat additions={additions} deletions={deletions} />
      </Pressable>
      <Pressable accessibilityRole="button" testID={singleID} disabled={disabled}
        accessibilityLabel={singleLabel} onPress={onSingle} style={s.single}>
        <ChangeStatus status={status} />
      </Pressable>
    </View>
  );
}

export function ReviewTree({files,stats,areas,filtering=false,choose,empty}:{
  files:GitChange[]; stats?:ReadonlyMap<GitChange,Counts>; areas:Record<GitArea,string>;
  filtering?:boolean; choose(file:GitChange):void; empty?:React.ReactElement;
}) {
  const [closed,setClosed]=useState(new Set<string>());
  const [selection,select]=useState("");
  const {items,duplicates}=React.useMemo(()=>{
    const seen=new Set<string>(),duplicates=new Set<string>();
    const headers=files.map(change=>{
      if (seen.has(change.path)) duplicates.add(change.path);
      seen.add(change.path);
      // Unknown counts must propagate to all ancestors.
      return {change,path:change.path,additions:stats?.get(change)?.additions??NaN,
        deletions:stats?.get(change)?.deletions??NaN};
    });
    const tree=compressSingleChildChains(buildDiffTree(headers));
    return {items:flattenDiffTree(tree,filtering?new Set():closed), duplicates};
  },[files,stats,filtering,closed]);
  return <FlatList data={items} keyboardShouldPersistTaps="handled"
    style={{flex:1}} contentContainerStyle={{paddingBottom:32}} ListEmptyComponent={empty}
    keyExtractor={row=>row.kind==="folder"?"dir:"+row.dirPath:row.file.change.area+":"+row.file.path}
    renderItem={({item:row})=>{
      if(row.kind==="folder"){
        const folded=!filtering && closed.has(row.dirPath);
        return <ReviewRow folder name={row.displayName} label={row.dirPath} depth={row.depth}
          selected={selection===row.dirPath} expanded={!folded} disabled={filtering}
          additions={row.additions} deletions={row.deletions} onPress={()=>{
            select(row.dirPath); setClosed(old=>{
              const next=new Set(old);
              if(folded)next.delete(row.dirPath);else next.add(row.dirPath);
              return next;
            });
          }}/>;
      }
      const file=row.file.change;
      return <ReviewRow name={file.path.split("/").pop()!} label={"切换到"+areas[file.area]+"："+file.path}
        depth={row.depth} status={file.status}
        area={!stats?.has(file)||duplicates.has(file.path)?areas[file.area]:undefined}
        additions={row.file.additions} deletions={row.file.deletions}
        onPress={()=>choose(file)}/>;
    }}/>;
}

export const REVIEW_HEADER_HEIGHT=30;
const useStyles=themedStyles(c=>({
  row:{flexDirection:"row", alignItems:"center", justifyContent:"space-between", paddingVertical:6, paddingRight:8},
  active:{backgroundColor:c.dark?"#1E2120":"#e4e4e7"},
  left:{flexDirection:"row",alignItems:"center",gap:8,flex:1,minWidth:0},
  right:{flexDirection:"row",alignItems:"center",gap:8,flexShrink:0},
  chevron:{color:c.dark?"#717574":"#a1a1aa"},
  down:{transform:[{rotate:"90deg"}]},
  name:{fontSize:14,fontWeight:"normal",color:c.ink,opacity:0.76,flexShrink:1,minWidth:0,userSelect:"none"},
  hover:{opacity:1},
  area:{fontSize:12,color:c.muted},
  document:{height:REVIEW_HEADER_HEIGHT,overflow:"hidden",backgroundColor:c.canvas,borderBottomWidth:1,borderBottomColor:c.dark?"#2F3534":"#ececf1",flexDirection:"row"},
  fileLabel:{flexDirection:"row",alignItems:"center",flex:1,minWidth:0,gap:4},
  main:{height:28,flex:1,minWidth:0,paddingLeft:12,flexDirection:"row",alignItems:"center"},
  single:{width:30,height:28,alignItems:"center",justifyContent:"center"},
  directory:{fontSize:14,fontWeight:"normal",color:c.dark?"#A1A5A4":"#71717a",flex:1,minWidth:0,userSelect:"none"},
}));
