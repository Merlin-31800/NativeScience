import React, { useEffect, useState } from "react";
import { Text } from "react-native";
import { useTheme } from "./Theme";
import { rowText, syntaxForRows, type SyntaxRows } from "./mobileSyntax";

type Result = NonNullable<Awaited<ReturnType<typeof syntaxForRows>>>;

export function useSyntaxRows(path: string, rows: SyntaxRows) {
  const { dark } = useTheme();
  const [ready, setReady] = useState<{
    path: string;
    rows: SyntaxRows;
    result: Result;
  }>();

  useEffect(() => {
    const controller = new AbortController();
    setReady(undefined);
    void syntaxForRows(path, rows, controller.signal).then((result) => {
      if (!controller.signal.aborted && result)
        setReady({ path, rows, result });
    });
    return () => controller.abort();
  }, [path, rows]);

  // Never paint stale content between a file/patch change and effect cleanup.
  const syntax =
    ready?.path === path && ready.rows === rows ? ready.result : undefined;
  const palette = dark ? syntax?.dark : syntax?.light;
  return function renderSyntax(index: number) {
    const tokens = syntax?.lines[index];
    const raw = rowText(rows[index]);
    if (!palette || !tokens || !raw)
      return raw.slice(0, 4096).replace(/\t/g, "    ") || " ";
    // Inherit the selectable parent's monospace font and line height.
    return tokens.map(({ style, text }, key) => {
      const content = text.replace(/\t/g, "    ");
      return style ? (
        <Text key={key} style={{ color: palette[style] }}>
          {content}
        </Text>
      ) : (
        content
      );
    });
  };
}
