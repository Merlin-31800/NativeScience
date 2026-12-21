import { themedStyles } from "./Theme";
import React, { useMemo, useState } from "react";
import {
  FlatList,
  Image,
  Platform,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { Text } from "./Typography";
import { useSyntaxRows } from "./useSyntaxRows";
import type { RemoteFile } from "../../../src/shared/remoteFiles";
import { MessageMarkdown } from "./MessageContent";
import { HorizontalScroll } from "./MobilePanels";
import { resolveFileLink } from "../../../src/shared/remoteFiles";

const font = Platform.OS === "ios" ? "Menlo" : "monospace";
export function fileBytes(bytes: number) {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1048576
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${(bytes / 1048576).toFixed(1)} MiB`;
}
function Source({ content, path }: { content: string; path: string }) {
  const s = useStyles();
  const lines = useMemo(
    () => content.replace(/\r\n/g, "\n").split("\n"),
    [content],
  );
  const renderSyntax = useSyntaxRows(path, lines);
  const length = useMemo(
    () =>
      lines.reduce(
        (maximum, line) =>
          Math.max(
            maximum,
            line.slice(0, 4096).replace(/\t/g, "    ").length * 2,
          ),
        40,
      ),
    [lines],
  );
  return (
    <View style={s.body}>
      {lines.some((line) => line.length > 4096) && (
        <Text style={s.hint}>
          长行只展示前 4096 个字符，请在电脑端查看完整长行。
        </Text>
      )}
      <HorizontalScroll
        style={s.body}
        contentContainerStyle={{ minWidth: "100%" }}
        accessibilityLabel="源码，可左右滚动"
      >
        <FlatList
          testID="file-source"
          data={lines}
          style={{ width: length * 8 + 64 }}
          initialNumToRender={24}
          windowSize={9}
          keyExtractor={(_, index) => String(index)}
          getItemLayout={(_, index) => ({
            length: 23,
            offset: 23 * index,
            index,
          })}
          renderItem={({ index }) => (
            <View style={s.line}>
              <Text style={s.lineNumber}>{index + 1}</Text>
              <Text selectable numberOfLines={1} style={s.code}>
                {renderSyntax(index)}
              </Text>
            </View>
          )}
        />
      </HorizontalScroll>
    </View>
  );
}
export function FilePreview({
  file,
  open,
}: {
  file: RemoteFile;
  open(path: string, directory: boolean): void;
}) {
  const s = useStyles();
  const [mode, setMode] = useState<"preview" | "source">(
    file.kind === "text" && file.markdown ? "preview" : "source",
  );
  const [notice, setNotice] = useState("");
  const [zoom, setZoom] = useState(1);
  const [imageFailed, setImageFailed] = useState(false);
  const viewport = useWindowDimensions();
  function link(href: string) {
    const target = resolveFileLink(file.path, href);
    if (target) open(target.path, target.directory);
    else setNotice("此链接无法在工作区只读预览中打开。");
    return false;
  }
  if (file.kind === "unsupported")
    return (
      <View style={s.empty}>
        <Text style={s.emptyTitle}>暂不支持此文件预览</Text>
        <Text style={s.hint}>{file.reason}</Text>
      </View>
    );
  const width =
    file.kind === "image"
      ? Math.min(
          viewport.width - 32,
          (Math.max(160, viewport.height - 260) * file.width) / file.height,
        )
      : 0;
  return (
    <View style={s.body}>
      <View style={s.tools}>
        <Text style={s.language}>
          {file.kind === "text"
            ? `${file.language} · ${file.content.split("\n").length} 行`
            : `${file.width} × ${file.height}`}
        </Text>
        {file.kind === "text" && file.markdown && (
          <View style={s.modes}>
            {(["preview", "source"] as const).map((value) => (
              <Pressable
                key={value}
                accessibilityRole="button"
                accessibilityLabel={
                  value === "preview" ? "查看 Markdown 预览" : "查看文件源码"
                }
                accessibilityState={{ selected: mode === value }}
                onPress={() => setMode(value)}
                style={[s.mode, mode === value && s.selected]}
              >
                <Text style={s.modeText}>
                  {value === "preview" ? "预览" : "源码"}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
        {file.kind === "image" && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={zoom === 1 ? "放大图片" : "适配图片"}
            style={s.mode}
            onPress={() => setZoom(zoom === 1 ? 2 : 1)}
          >
            <Text style={s.modeText}>{zoom === 1 ? "放大" : "适配"}</Text>
          </Pressable>
        )}
      </View>
      {!!notice && (
        <Text accessibilityRole="alert" style={s.notice}>
          {notice}
        </Text>
      )}
      {file.kind === "image" ? (
        imageFailed ? (
          <View style={s.empty}>
            <Text style={s.hint}>图片无法解码，请在电脑端查看。</Text>
          </View>
        ) : (
          <ScrollView style={s.body} contentContainerStyle={s.imageScroll}>
            <HorizontalScroll contentContainerStyle={s.imageScroll}>
              <Image
                testID="file-image"
                accessibilityLabel={`图片预览：${file.path}`}
                source={{ uri: `data:${file.mime};base64,${file.data}` }}
                resizeMode="contain"
                onError={() => setImageFailed(true)}
                style={{
                  width: width * zoom,
                  height: Math.max(
                    1,
                    (width * zoom * file.height) / file.width,
                  ),
                }}
              />
            </HorizontalScroll>
          </ScrollView>
        )
      ) : mode === "preview" ? (
        <ScrollView
          style={s.body}
          contentContainerStyle={s.markdown}
          testID="file-markdown"
        >
          <MessageMarkdown
            content={file.content}
            disableImages
            onLinkPress={link}
          />
        </ScrollView>
      ) : (
        <Source path={file.path} content={file.content} />
      )}
    </View>
  );
}
const useStyles = themedStyles((c) => ({
  body: { flex: 1, minHeight: 0, minWidth: 0 },
  tools: {
    minHeight: 48,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    borderBottomWidth: 1,
    borderColor: c.line,
  },
  language: { fontSize: 12, color: c.muted, flexShrink: 1 },
  modes: { flexDirection: "row", gap: 4 },
  mode: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: "center",
    paddingHorizontal: 12,
    borderRadius: 9,
  },
  selected: { backgroundColor: c.bubble },
  modeText: { color: c.ink, fontSize: 13 },
  line: { height: 23, flexDirection: "row", alignItems: "center" },
  lineNumber: {
    width: 48,
    textAlign: "right",
    paddingRight: 12,
    fontSize: 11,
    color: c.subtle,
    fontFamily: font,
  },
  code: {
    fontFamily: font,
    color: c.ink,
    fontSize: 13,
    lineHeight: 23,
    flex: 1,
    ...(Platform.OS === "web" ? ({ whiteSpace: "pre" } as any) : {}),
  },
  markdown: { paddingHorizontal: 16, paddingVertical: 12 },
  imageScroll: { flexGrow: 1, justifyContent: "center", alignItems: "center" },
  empty: {
    flex: 1,
    padding: 24,
    gap: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  emptyTitle: { fontSize: 18, color: c.ink, fontWeight: "600" },
  hint: { color: c.muted, fontSize: 13, lineHeight: 21, padding: 8 },
  notice: {
    backgroundColor: c.warning,
    color: c.warningText,
    padding: 10,
    fontSize: 13,
    lineHeight: 20,
  },
}));
