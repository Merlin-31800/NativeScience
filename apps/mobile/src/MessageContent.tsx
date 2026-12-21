import React, { memo, useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { Text, typography } from "./Typography";
import { HorizontalScroll } from "./MobilePanels";
import { themedStyles } from "./Theme";
import Markdown, {
  MarkdownIt,
  renderRules,
  type RenderRules,
} from "react-native-markdown-display";
import type { ChatMessage } from "../../../src/shared/types";
import {
  matchingResult,
  outputPreview,
  presentReply,
  toolState,
  type ToolBlock,
} from "./messagePresentation";
import { createMarkdownSplit } from "./streamingMarkdown";
import { useRevealedText } from "./useRevealedText";
import { t } from "./mobileText";

const monospace = Platform.OS === "ios" ? "Menlo" : "monospace";
function CodePanel({ content }: { content: string }) {
  const s = useStyles();
  return (
    <HorizontalScroll
      style={s.codePanel}
      accessibilityLabel={t("Scrollable code")}
    >
      <Text selectable style={s.code}>
        {content.replace(/\n$/, "")}
      </Text>
    </HorizontalScroll>
  );
}
const rules: RenderRules = {
  // The library's default inline code has 10px padding on every side. A text
  // span must stay in the paragraph's line box, especially in iPhone Safari.
  code_inline: (node, _children, _parents, styles) => (
    <Text
      key={node.key}
      testID="markdown-inline-code"
      selectable
      style={styles.inlineCode}
    >
      {node.content}
    </Text>
  ),
  list_item: (node, children, parents, styles, inherited) => {
    // Only the nearest list controls the marker, including mixed nested lists.
    if (parents[0]?.type !== "bullet_list") {
      return renderRules.list_item?.(
        node,
        children,
        parents.slice(0, 1),
        styles,
        inherited,
      );
    }
    return (
      <View key={node.key} style={styles.bulletItem}>
        <View accessible={false} style={styles.bullet} />
        {children}
      </View>
    );
  },
  fence: (node) => <CodePanel key={node.key} content={node.content} />,
  code_block: (node) => <CodePanel key={node.key} content={node.content} />,
  table: (node, children, _parents, styles) => (
    <HorizontalScroll key={node.key} style={styles.tableScroll}>
      <View style={styles.table}>{children}</View>
    </HorizontalScroll>
  ),
};
const useMarkdownStyles = themedStyles((c) => ({
  bulletItem: { paddingLeft: 34, minWidth: 0, gap: 8 },
  bullet: {
    position: "absolute",
    left: 8,
    top: 9,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: c.ink,
  },
  inlineCode: {
    fontSize: 14.5,
    lineHeight: 21,
    color: c.codeText,
    backgroundColor: c.code,
    borderRadius: 12,
    borderWidth: 0,
    ...(Platform.OS === "web"
      ? ({
          paddingHorizontal: 7,
          paddingVertical: 2,
          marginHorizontal: 2,
          overflowWrap: "anywhere",
          boxDecorationBreak: "clone",
          WebkitBoxDecorationBreak: "clone",
        } as any)
      : {}),
  },
  tableScroll: { maxWidth: "100%", marginVertical: 7 },
  table: {
    minWidth: 360,
    borderWidth: 1,
    borderColor: c.line,
    borderRadius: 6,
  },

  body: {
    ...typography(),
    color: c.ink,
    gap: 14,
    fontSize: 17,
    lineHeight: 27,
    ...(Platform.OS === "web" ? { overflowWrap: "anywhere" } : {}),
  },
  strong: { ...typography("600"), fontWeight: "600" },
  paragraph: { marginTop: 0, marginBottom: 0 },
  bullet_list: { gap: 12 },
  ordered_list: { gap: 8 },
  imageLabel: { color: c.muted, fontSize: 13 },
  image: { borderRadius: 22, overflow: "hidden", backgroundColor: c.card },
  heading1: {
    ...typography("600"),
    fontWeight: "600",
    fontSize: 23,
    lineHeight: 31,
    marginTop: 4,
    marginBottom: 0,
  },
  heading2: {
    ...typography("600"),
    fontWeight: "600",
    fontSize: 20,
    lineHeight: 28,
    marginTop: 2,
    marginBottom: 0,
  },
  heading3: {
    ...typography("600"),
    fontWeight: "600",
    fontSize: 18,
    lineHeight: 25,
    letterSpacing: -0.18,
    marginTop: 2,
    marginBottom: 0,
  },
  hr: { backgroundColor: c.line },
  blocklink: { borderColor: c.line },
  link: { color: c.link, textDecorationLine: "underline" },
  blockquote: {
    borderLeftWidth: 3,
    borderColor: c.line,
    backgroundColor: c.card,
    paddingHorizontal: 10,
    marginVertical: 7,
  },
  th: { minWidth: 110, padding: 8 },
  td: { minWidth: 110, padding: 8 },
  tr: { borderColor: c.line },
}));
export const MessageMarkdown = memo(function MessageMarkdown({
  content,
  onLinkPress,
  disableImages = false,
  preview = false,
}: {
  content: string;
  onLinkPress?(url: string): boolean;
  disableImages?: boolean;
  preview?: boolean;
}) {
  const markdownStyles = useMarkdownStyles();
  return (
    <Markdown
      markdownit={markdownParser}
      rules={{
        ...rules,
        ...(preview
          ? {
              link: (node, children, _parents, styles) => (
                <Text key={node.key} style={styles.link}>
                  {children}
                </Text>
              ),
              blocklink: (node, children) => (
                <View key={node.key}>{children}</View>
              ),
            }
          : onLinkPress
            ? {
                link: (node, children, _parent, styles) => (
                  <Text
                    key={node.key}
                    accessibilityRole="link"
                    style={styles.link}
                    onPress={() => onLinkPress(node.attributes.href)}
                  >
                    {children}
                  </Text>
                ),
                blocklink: (node, children) => (
                  <Pressable
                    key={node.key}
                    accessibilityRole="link"
                    onPress={() => onLinkPress(node.attributes.href)}
                  >
                    {children}
                  </Pressable>
                ),
              }
            : {}),
        ...(disableImages
          ? {
              image: (node) => (
                <Text key={node.key} style={markdownStyles.imageLabel}>
                  〔{t("Image")} ·{" "}
                  {node.attributes?.alt || t("Open from file list")}〕
                </Text>
              ),
            }
          : {}),
      }}
      onLinkPress={onLinkPress}
      style={markdownStyles}
    >
      {content}
    </Markdown>
  );
});

const markdownParser = new MarkdownIt({ typographer: true });
const blockParser = new MarkdownIt({ typographer: true }).disable("inline");
const MarkdownHead = memo(function MarkdownHead({
  parts,
}: {
  parts: string[];
}) {
  return (
    <>
      {parts.map((part, index) => (
        <MessageMarkdown key={index} content={part} />
      ))}
    </>
  );
});
function StreamingMarkdown({
  content,
  pace,
}: {
  content: string;
  pace: boolean;
}) {
  const visible = useRevealedText(content, pace);
  const split = useMemo(() => createMarkdownSplit(blockParser), []);
  const { head, tail } = split(visible);
  return (
    <>
      <MarkdownHead parts={head} />
      {!!tail && <MessageMarkdown content={tail} preview />}
    </>
  );
}

interface DetailProps {
  onToggleDetail?: () => void;
}
function Thinking({
  content,
  onToggleDetail,
}: { content: string } & DetailProps) {
  const s = useStyles();
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={s.detailCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => {
          onToggleDetail?.();
          setExpanded(!expanded);
        }}
        style={s.expand}
      >
        <Text style={s.detailTitle}>
          {expanded ? t("Hide progress") : t("Show progress")}
        </Text>
      </Pressable>
      {expanded && (
        <Text selectable style={s.thinking}>
          {content}
        </Text>
      )}
    </View>
  );
}
function ToolCard({
  block,
  streaming,
  expanded,
  toggle,
}: {
  block: ToolBlock;
  streaming: boolean;
  expanded: boolean;
  toggle(): void;
}) {
  const s = useStyles();
  const state = toolState(block, streaming);
  const result = matchingResult(block);
  const live =
    streaming && block.status === "running" && !result
      ? block.liveOutput
      : undefined;
  return (
    <View testID={`tool-${block.toolCall.id}`} style={s.detailCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={toggle}
        style={s.toolHeading}
      >
        <Text style={s.toolName} numberOfLines={2}>
          {block.toolCall.description || block.toolCall.name}
        </Text>
        <Text style={[s.toolStatus, state === t("Failed") && s.error]}>
          {state} {expanded ? "−" : "+"}
        </Text>
      </Pressable>
      {expanded && (
        <View style={s.details}>
          <Text style={s.caption}>
            {block.toolCall.name} · {t("Tool arguments")}
          </Text>
          <CodePanel
            content={outputPreview(
              JSON.stringify(block.toolCall.arguments, null, 2),
            )}
          />
          {(!!result || !!live) && (
            <>
              <Text style={s.caption}>
                {result
                  ? result.isError
                    ? t("Error details")
                    : t("Tool result")
                  : t("Live output")}
              </Text>
              <ScrollView nestedScrollEnabled style={s.output}>
                <Text selectable style={s.outputText}>
                  {outputPreview(
                    result?.error || result?.output || live || t("No output"),
                  )}
                </Text>
              </ScrollView>
            </>
          )}
        </View>
      )}
    </View>
  );
}

function ToolGroup({
  tools,
  streaming,
  onToggleDetail,
}: {
  tools: ToolBlock[];
  streaming: boolean;
} & DetailProps) {
  const s = useStyles();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState(false);
  const completed = new Set(
    tools
      .filter((block) => toolState(block, streaming) === t("Completed"))
      .map((block) => block.id),
  );

  function toggle(id: string) {
    onToggleDetail?.();
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setExpanded(next);
  }
  return (
    <>
      {completed.size > 1 && (
        <Pressable
          style={[s.detailCard, s.toolHeading]}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => {
            onToggleDetail?.();
            setOpen(!open);
            if (open)
              setExpanded(
                new Set([...expanded].filter((id) => !completed.has(id))),
              );
          }}
        >
          <Text style={s.detailTitle}>
            {t("Completed tools").replace("{count}", String(completed.size))}
          </Text>
          <Text style={s.toolStatus}>{open ? "−" : "+"}</Text>
        </Pressable>
      )}
      {tools.map((block) =>
        completed.size > 1 &&
        !open &&
        !expanded.has(block.id) &&
        completed.has(block.id) ? null : (
          <ToolCard
            key={block.id}
            block={block}
            streaming={streaming}
            expanded={expanded.has(block.id)}
            toggle={() => toggle(block.id)}
          />
        ),
      )}
    </>
  );
}

export const MessageContent = memo(function MessageContent({
  message,
  showActivity = true,
  paceText = true,
  onToggleDetail,
}: {
  message: ChatMessage;
  showActivity?: boolean;
  paceText?: boolean;
} & DetailProps) {
  const s = useStyles();
  const { groups, error } = presentReply(message);
  const streaming = !!message.isStreaming && !error;
  return (
    <View style={s.message} key={message.id}>
      {groups.map((block, index) =>
        block.type === "text" ? (
          <View
            key={block.id}
            testID={`message-text-${block.id}`}
            style={s.message}
          >
            {streaming && index === groups.length - 1 ? (
              <StreamingMarkdown content={block.content} pace={paceText} />
            ) : (
              <MessageMarkdown content={block.content} />
            )}
          </View>
        ) : block.type === "thinking" ? (
          <Thinking
            key={block.id}
            content={block.content}
            onToggleDetail={onToggleDetail}
          />
        ) : (
          <ToolGroup
            key={block.id}
            tools={block.tools}
            streaming={streaming}
            onToggleDetail={onToggleDetail}
          />
        ),
      )}
      {!!error && (
        <Text selectable accessibilityRole="alert" style={s.error}>
          {t("Response failed")} · {error}
        </Text>
      )}
      {showActivity && !groups.length && streaming && (
        <Text style={s.thinking}>{t("Working…")}</Text>
      )}
      {showActivity && !!groups.length && streaming && (
        <Text style={s.caption}>{t("Generating…")}</Text>
      )}
    </View>
  );
});
const useStyles = themedStyles((c) => ({
  message: { minWidth: 0, gap: 14 },
  codePanel: {
    maxWidth: "100%",
    borderRadius: 9,
    backgroundColor: c.code,
    marginVertical: 5,
  },
  code: {
    fontFamily: monospace,
    fontSize: 12,
    lineHeight: 19,
    padding: 12,
    color: c.codeText,
  },
  detailCard: {
    borderRadius: 16,
    backgroundColor: c.card,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  expand: { minHeight: 44, justifyContent: "center" },
  detailTitle: {
    fontSize: 13,
    lineHeight: 20,
    color: c.muted,
    fontWeight: "600",
  },
  thinking: { fontSize: 13, lineHeight: 21, color: c.muted, marginTop: 5 },
  toolHeading: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  toolName: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    lineHeight: 20,
    color: c.ink,
    fontWeight: "600",
  },
  toolStatus: { fontSize: 12, color: c.muted },
  error: { color: c.error },
  details: { marginTop: 10, gap: 4 },
  caption: { fontSize: 11, color: c.muted },
  output: { maxHeight: 220 },
  outputText: {
    fontFamily: monospace,
    fontSize: 12,
    lineHeight: 19,
    color: c.muted,
  },
}));
