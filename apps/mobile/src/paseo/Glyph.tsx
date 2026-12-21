// The symbols come from the Lucide icon table. File symbols are static,
// licensed Material Icon Theme artwork, never XML supplied by a workspace.
import React from "react";
import { Platform } from "react-native";
import { glyphs } from "./glyphs";
import { getFileIconSvg } from "./file-icon-svg";

type Shape = readonly [string, Readonly<Record<string, string | number>>];
const web = Platform.OS === "web";
const svg = web ? null : require("react-native-svg");
function shape([tag, attrs]: Shape, i: number) {
  return React.createElement(web ? tag : svg[tag[0].toUpperCase() + tag.slice(1)], {key: i, ...attrs});
}

export function Glyph({name, size = 16, color}: {
  name: keyof typeof glyphs; size?: number; color: string;
}) {
  return React.createElement(web ? "svg" : svg.Svg, {
    width:size, height:size, viewBox:"0 0 24 24", fill:"none", stroke:color,
    strokeWidth:2, strokeLinecap:"round", strokeLinejoin:"round", "aria-hidden":true,
    style:{flexShrink:0},
  }, (glyphs[name] as readonly Shape[]).map(shape));
}

export function FileIcon({fileName}: {fileName:string}) {
  const xml = getFileIconSvg(fileName);
  if (web) return <img alt="" width={16} height={16} draggable={false} style={{flexShrink:0}}
    src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml)} />;
  return React.createElement(svg.SvgXml, {xml, width:16, height:16});
}

export function UsageRing({track, color, percent}: {track:string; color:string; percent?:number}) {
  const radius = 7, circumference = 2 * Math.PI * radius;
  const circle = web ? "circle" : svg.Circle;
  const common = {cx:8, cy:8, r:radius, strokeWidth:2, fill:"none"};
  return React.createElement(web ? "svg" : svg.Svg, {
    width:16, height:16, viewBox:"0 0 16 16", "aria-hidden":true,
  }, React.createElement(circle, {...common, stroke:track}),
    percent == null ? null : React.createElement(circle, {...common, stroke:color,
      strokeLinecap:"round", strokeDasharray:circumference,
      strokeDashoffset:circumference*(1-Math.min(100,Math.max(0,percent))/100), transform:"rotate(-90 8 8)"}));
}
