// Compact, completed activity. Adapted from Paseo message.tsx (460ba8e, Apache 2.0).
import React, { useState } from "react";
import { Platform, StyleSheet, Pressable, Text, View } from "react-native";
import { useTheme } from "../Theme";
import { Glyph } from "./Glyph";

const icons = {
  read:"eye", edit:"pencil", write:"pencil", terminal:"square-terminal",
  search:"search", tool:"wrench",
} as const;

const styles=StyleSheet.create({
  header:{borderRadius:8,borderWidth:1,borderColor:"transparent",
    paddingHorizontal:8,paddingVertical:4,overflow:"hidden"},
  pressed:{opacity:0.9},
  label:{fontWeight:"normal",fontSize:14,flexShrink:0},
  summary:{fontWeight:"normal",fontSize:14,flexShrink:1,minWidth:0,marginLeft:8},
  inactive:{color:"#A1A5A4"},
  inactiveLight:{color:"#71717a"},
  active:{color:"#fafafa"},
  activeLight:{color:"#1a1a1e"},
});

export function ActivityRow({icon,action,target,label,onPress,expanded=false}:{
  icon:keyof typeof icons; action:string; target:string;
  label:string; onPress():void; expanded?:boolean;
}) {
  const [pressed,setPressed]=useState(false);
  const [hover,setHover]=useState(false);
  const {colors:c}=useTheme();
  const tone=hover ? (c.dark? styles.active:styles.activeLight) : (c.dark?styles.inactive:styles.inactiveLight);
  const color=tone.color;
  return <View style={{marginHorizontal:-13}}
      onPointerEnter={Platform.OS==="web"?()=>setHover(true):undefined}
      onPointerLeave={Platform.OS==="web"?()=>{setHover(false);setPressed(false)}:undefined}>
    <Pressable accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{expanded}} onPress={onPress}
      onPressIn={()=>setPressed(true)} onPressOut={()=>setPressed(false)}
      style={[styles.header,pressed && styles.pressed]}>
      <View style={{flexDirection:"row",alignItems:"center"}}>
        <View style={{width:22,height:22,alignItems:"center",justifyContent:"center",marginRight:4}}>
          <View key={hover?"open":"icon"} style={hover?{marginLeft:-4,transform:[{scale:1.3}]}:{marginLeft:-1}}>
            <Glyph name={hover?"chevron-right":icons[icon]} size={12} color={color}/>
          </View>
        </View>
        <View style={{flex:1,flexDirection:"row",alignItems:"center",overflow:"hidden"}}>
          <Text numberOfLines={1} style={[styles.label,tone]}>{action}</Text>
          {!!target && <Text numberOfLines={1} style={[styles.summary,tone]}>{target}</Text>}
        </View>
      </View>
    </Pressable>
  </View>;
}
