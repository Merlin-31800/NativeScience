import React from "react";
import { createRoot } from "react-dom/client";
import { View, Text, Pressable } from "react-native";
import MarkdownIt from "markdown-it";
import { lightTheme, darkTheme } from "@/styles/theme";
import { createMarkdownStyles } from "@/components/markdown/styles";
import Enriched from "enriched";
import { original, glyph, stroke } from "spec";
import ArrowUp from "../../node_modules/lucide-react/dist/esm/icons/arrow-up.mjs";
import * as r from "@/agent-stream/text-reveal";
import { SubmitAction, UserBubble, PromptText } from "local/ChatSurface";
import { ThemeContext, light, night } from "local/Theme";
import { richBody } from "local/RichBody.web";
import * as n from "local/textReveal";
import { createMarkdownSplit } from "local/streamingMarkdown";
const parser = new MarkdownIt({ typographer: false });
const samples = {
  prompt: "请阅读 docs/README.md，核对最新的三项更改，并按优先级整理成表格。",
  prose:
    "## 本次变更\n\n已核对 **三个文件**，共新增 28 行。可运行 `git diff --stat` 检查变更。\n第二行保留 --flag 和 (c) 原文。\n\n建议先确认 *接口约定*，再合并。",
  outline:
    "# 项目进展\n\n## 计划与范围\n\n### 代码审查\n\n#### 本次提交\n\n##### 待办\n\n###### 其他\n\n- 读取目录\n- 检查差异\n\n1. 更新 README\n2. 运行单元测试",
  table:
    "### 文件统计\n\n| 文件 | 类型 | 新增 | 删除 |\n|:---|:---:|---:|---:|\n| `App.tsx` | 编辑 | 16 | 3 |\n| README.md | 文档 | 8 | 0 |\n| styles.ts | 样式 | 4 | 12 |\n\n合计 **28** 行新增。",
  wide: "| 文件 | 内容 |\n|---|---|\n| 配置 | `packages/mobile/components/ConversationHeader.tsx` |\n| 更新 | 兼容窄屏与横向滚动 |",
  code: "输出结果如下\n\n```ts\nconst visible = files.filter(file => file.changed);\nconsole.log(visible);\n```\n\n检查 `visible.length`。",
  quote: "> 检查通过\n> 无需额外操作\n\n**提示**  保留草稿。",
  send: "",
  disabled: "",
};
window.clicks = [0, 0];
function Item({ id, side, dark }) {
  const content = samples[id],
    theme = dark ? darkTheme : lightTheme,
    colors = dark ? night : light;
  const spec = original(theme),
    disabled = id === "disabled",
    click = () => window.clicks[side]++;
  const control = id === "send" || disabled;
  const body =
    side === 0 ? (
      control ? (
        <Pressable
          accessibilityRole="button"
          disabled={disabled}
          style={({ pressed }) => [
            spec.target,
            pressed && spec.pressed,
            disabled && spec.disabled,
          ]}
          onPress={click}
        >
          <View style={spec.send}>
            <ArrowUp
              size={glyph}
              strokeWidth={stroke}
              color={spec.foreground}
            />
          </View>
        </Pressable>
      ) : id === "prompt" ? (
        <View style={{ alignSelf: "flex-end", maxWidth: "100%" }}>
          <View style={spec.bubble}>
            <Text selectable style={spec.text}>
              {content}
            </Text>
          </View>
        </View>
      ) : (
        <Enriched
          markdown={content}
          {...createMarkdownStyles(theme, { blockGap: spec.gap })}
          md4cFlags={{ hardSoftBreaks: true, latexMath: false }}
        />
      )
    ) : (
      <ThemeContext.Provider value={{ colors, dark, toggleTheme: () => {} }}>
        {control ? (
          <SubmitAction disabled={disabled} onPress={click} label="发送任务" />
        ) : id === "prompt" ? (
          <UserBubble>
            <PromptText>{content}</PromptText>
          </UserBubble>
        ) : (
          richBody(content, parser, colors)
        )}
      </ThemeContext.Provider>
    );
  return (
    <section
      data-side={side}
      style={{
        backgroundColor: side === 0 ? theme.colors.surface0 : colors.canvas,
        boxSizing: "border-box",
        width: "50%",
        padding: 20,
        minHeight: control ? 100 : 0,
        display: "flex",
        flexDirection: "column",
        alignItems: control ? "center" : "stretch",
        justifyContent: control ? "center" : "flex-start",
      }}
    >
      {body}
    </section>
  );
}
const root = createRoot(document.getElementById("root"));
window.renderPairs = (dark) =>
  root.render(
    Object.keys(samples).map((id) => (
      <div style={{ display: "flex" }} data-pair={id} key={id + "-" + dark}>
        {[0, 1].map((side) => (
          <Item key={side} {...{ side, id, dark }} />
        ))}
      </div>
    )),
  );
window.trace = () =>
  [
    [
      "先",
      "查看中文和英文 README，整理 👨‍👩‍👧‍👦 ",
      "🇨",
      "🇳 文件。",
      "\n\n接下来运行 git diff --stat。",
    ],
    ["输出\n", "```js\n", "let x = 1;\n", "``", "`\n\n完成。"],
    ["准备", "读文件", "，检查变更", "。\n\n" + samples.table],
  ].map((parts, j) => {
    let text = parts[0],
      a = r.beginTextReveal(text),
      b = n.revealTarget(null, text, true),
      aAt = null,
      bAt = null,
      frames = [];
    const split = createMarkdownSplit(new MarkdownIt().disable("inline"));
    for (let i = 0; i < 100; i++) {
      const dt = [0, 8, 17, 24, 40][j === 2 ? i % 5 : 0],
        time = j === 2 ? Math.floor(i / 5) * 70 + dt : i * 17;
      const k = [1, 7, 20, 32].indexOf(i);
      if (k >= 0 && parts[k + 1]) {
        text += parts[k + 1];
        a = r.retargetTextReveal(a, text);
        b = n.revealTarget(b, text, true);
      }
      let fa = r.nextTextRevealFrame(aAt, time),
        fb = n.revealFrame(bAt, time);
      if (fa) {
        aAt = fa.frameAtMs;
        a = r.advanceTextReveal(a, fa.elapsedMs);
      }
      if (fb) {
        bAt = fb.at;
        b = n.advanceReveal(b, fb.elapsed);
      }
      const { head, tail } = split(n.visiblePrefix(b));
      frames.push([
        time,
        r.visibleRevealedText(a, { streaming: true }),
        head.join("") + tail,
      ]);
    }
    return frames;
  });
