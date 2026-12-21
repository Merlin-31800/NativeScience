// Adapted from getpaseo/paseo ee891d4, packages/app/src/components/diff-stat.tsx.
// Copyright (c) 2025-present Mohamed Boudra. Apache-2.0, see LICENSE.
// Adapted from Paseo 460ba8e. See LICENSE. Unknown totals stay hidden.
import React, { useState } from "react";
import { Pressable, View, Text } from "react-native";
import { themedStyles } from "../Theme";
import { Glyph } from "./Glyph";

export type Counts = { additions: number; deletions: number };
const formatter = new Intl.NumberFormat("en-US", { notation:"compact", maximumFractionDigits:1 });
const format = (value:number) => formatter.format(value).toLowerCase();

export function DiffStat({ additions, deletions }: Counts) {
  const s = useStyles();
  if (!Number.isFinite(additions) || !Number.isFinite(deletions)) return null;
  return (
    <View style={s.row} accessibilityLabel={`新增 ${additions} 行，删除 ${deletions} 行`}>
      <Text style={s.additions}>+{format(additions)}</Text>
      <Text style={s.deletions}>-{format(deletions)}</Text>
    </View>
  );
}

export function ChangeStatus({status}: {status:string}) {
  const s = useStyles();
  const added = status === "A" || status === "?", removed = status === "D";
  return <Glyph name={added ? "square-plus" : removed ? "square-minus" : "square-dot"} size={14}
    color={added ? s.additions.color : removed ? s.deletions.color : s.modified.color} />;
}

export function DiffPill({additions, deletions, onPress}:Counts & {onPress():void}) {
  const [hover, setHover] = useState(false);
  const s = useStyles();
  return <Pressable testID="composer-diff-stat-pill" accessibilityRole="button"
    accessibilityLabel={`上次查看的工作区变更，新增 ${additions} 行，删除 ${deletions} 行`}
    onPress={onPress} onHoverIn={()=>setHover(true)} onHoverOut={()=>setHover(false)}
    style={[s.body, hover && s.active]}>
    <DiffStat additions={additions} deletions={deletions} />
  </Pressable>;
}
const useStyles = themedStyles((c) => ({
  row: { flexDirection: "row", alignItems: "center", height:20, gap: 4, flexShrink: 0 },
  additions: { fontSize: 12, fontWeight:"normal", color: c.dark ? "#6cb17b" : "#3e704a" },
  deletions: { fontSize: 12, fontWeight:"normal", color: c.dark ? "#d8847b" : "#9d433b" },
  modified: { color: c.dark ? "#c09664" : "#7b5d39" },
  body: { alignSelf:"flex-start", flexDirection:"row", alignItems:"center", gap:8,
    minHeight:32, paddingHorizontal:12, paddingVertical:4, borderRadius:16,
    borderWidth:1, borderColor:c.dark ? "#2F3534" : "#ececf1",
    backgroundColor:c.dark ? "#1E2120" : "#fafafa" },
  active: { backgroundColor:c.dark ? "#272A29" : "#f4f4f5" },
}));
