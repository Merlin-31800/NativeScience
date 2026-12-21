import type { Palette } from "./Theme";
import type React from "react";
export interface Token {
  type: string;
  tag: string;
  content: string;
  nesting: number;
  hidden: boolean;
  attrGet(name: string): string | null;
  children: Token[] | null;
}
export type Parser = { parse(value: string, env: object): Token[] };
// Native platforms use the existing native markdown rules.
export function richBody(
  _text: string,
  _parser: Parser,
  _colors: Palette,
): React.ReactElement | null {
  return null;
}
