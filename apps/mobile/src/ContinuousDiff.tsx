import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import type {
  GitArea,
  GitChange,
  GitDiff,
} from "../../../src/shared/remoteGit";
import { DiffStat, type Counts } from "./paseo/DiffStat";

import { SwitchFile } from "./GitReviewSheets";
import { Glyph } from "./paseo/Glyph";
import { DocumentTitle, REVIEW_HEADER_HEIGHT } from "./paseo/ReviewRows";
import { Text } from "./Typography";
import { themedStyles } from "./Theme";
import type { reviewRows } from "./gitReview";

const labels = {
  "Continuous diff": "连续差异",
  "Read all changes": "连续查看所有差异",
  "Jump to file": "跳转文件",
  "Single file": "单文件",
  "Collapse file": "折叠文件",
  "Expand file": "展开文件",
  Wrap: "自动换行",
  "No wrap": "横向滚动",
  Retry: "重试",
  Unavailable: "未能读取该文件，请刷新变更后重试。",
  "Patch changed": "变更已更新，请刷新列表。",
  Writable: "可操作",
  "Read only": "只读",
  "Limited changes": "仅显示前 500 项，请在电脑查看完整变更。",
  "Omitted changes": "{n} 项路径无法安全预览，请在电脑查看。",
};
export const diffText = (key: keyof typeof labels) => labels[key];

const headerHeight = REVIEW_HEADER_HEIGHT;
const placeholderHeight = 172;
const rowBlockSize = 32;
export const CONTINUOUS_ROW_HEIGHT = 18;
const maxReaders = 2;
export interface LoadedPatch {
  value: GitDiff;
  review?: { file: string; revision: string };
}
type Row = ReturnType<typeof reviewRows>["lines"][number];
export interface DiffWindow {
  index: number;
  y: number;
  height: number;
  wrap: boolean;
}

// Use one vertical scroll surface. Keep the measured space of offscreen code
// even when a wrapped line, syntax colour or line-selection target changes size.
export function ContinuousRows({
  rows,
  render,
  window: viewport,
  width,
  choosing,
}: {
  rows: Row[];
  render: (item: Row) => React.ReactNode;
  window: DiffWindow;
  width: number;
  choosing: boolean;
}) {
  const heights = useRef(new Map<number, number>());
  const [revision, reflow] = useState(0);
  const blocks = useMemo(() => {
    let y = 0;
    const slices = [];
    for (let i = 0; i < rows.length; i += rowBlockSize) {
      const end = Math.min(i + rowBlockSize, rows.length);
      const height =
        heights.current.get(i) ?? (end - i) * (choosing ? 44 : CONTINUOUS_ROW_HEIGHT);
      slices.push({ start: i, end, y, height });
      y += height;
    }
    return slices;
  }, [rows, revision, choosing]);
  return (
    <View
      testID={"git-continuous-lines-" + viewport.index}
      style={viewport.wrap ? undefined : { width }}
    >
      {blocks.map(({ start, end, y, height }) => {
        // Include the file toolbar in the leading overscan.
        const visible =
          y + height >= viewport.y - viewport.height - 192 &&
          y <= viewport.y + viewport.height * 2 + 192;
        if (!visible) return <View key={start} style={{ height }} />;
        return (
          <View
            key={start}
            onLayout={(event) => {
              const size = Math.round(event.nativeEvent.layout.height);
              if (size > 0 && size !== heights.current.get(start)) {
                heights.current.set(start, size);
                if (size !== height) reflow((v) => v + 1);
              }
            }}
          >
            {rows.slice(start, end).map((row) => (
              <React.Fragment key={row.id}>{render(row)}</React.Fragment>
            ))}
          </View>
        );
      })}
    </View>
  );
}

type Props = {
  files: GitChange[];
  refresh():void;
  listChanges():void;
  onTotals?(counts: Counts | undefined): void;
  areas: Record<GitArea, string>;
  active: boolean;
  online: boolean;
  load: (file: GitChange) => Promise<LoadedPatch>;
  openSingle: (file: GitChange) => void;
  render: (
    file: GitChange,
    patch: LoadedPatch,
    window: DiffWindow,
  ) => React.ReactNode;
};
type Cell = LoadedPatch | { error: string };
type Section = { index: number; top: number; height: number; closed: boolean };
function fileAt(sections: Section[], y: number) {
  const index = sections.findIndex((s) => s.top + s.height > y);
  return index < 0 ? sections.length - 1 : index;
}

export function ContinuousDiff({
  files,
  refresh,
  listChanges,
  onTotals,
  areas,
  active,
  online,
  load,
  openSingle,
  render,
}: Props) {
  const s = useStyles();
  const [options, setOptions] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [folded, setFolded] = useState(new Set<number>());
  const [heights, setHeights] = useState(new Map<number, number>());
  const [cells, setCells] = useState(new Map<number, Cell>());
  const [viewport, setViewport] = useState(640);
  const [bucket, setBucket] = useState(0);
  const [current, setCurrent] = useState(0);
  const scroll = useRef<ScrollView>(null);
  const offset = useRef(0);
  const sections = useMemo(() => {
    let top = 0;
    return files.map((_, index) => {
      const closed = folded.has(index);
      const height =
        headerHeight + (closed ? 0 : (heights.get(index) ?? placeholderHeight));
      const item = { index, top, closed, height };
      top += height;
      return item;
    });
  }, [files, heights, folded]);
  const previous = useRef(sections);
  function position(y: number, move = false) {
    offset.current = Math.max(0, y);
    setCurrent(fileAt(sections, offset.current));
    setBucket(Math.floor(offset.current / 128) * 128);
    if (move) scroll.current?.scrollTo({ y: offset.current, animated: false });
  }
  // Changing the height of an earlier file must not move the row being read.
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = sections;
    if (old === sections || !sections.length) return;
    const anchor = fileAt(old, offset.current);
    const section = sections[anchor];
    if (!section) return;
    const next =
      section.top +
      Math.max(
        0,
        Math.min(
          offset.current - old[anchor].top,
          section.height - headerHeight,
        ),
      );
    if (next !== offset.current) position(next, true);
  }, [sections]);
  const visible = useMemo(
    () => {
      // A fast jump can arrive before the latest measured heights. Never
      // unmount every file, which would reset the native scroll offset to 0.
      const lastTop = sections.at(-1)?.top ?? 0;
      const start = Math.min(lastTop, bucket - viewport);
      return sections.filter(
        section => section.top + section.height > start &&
          section.top < bucket + 2 * viewport + 128,
      );
    },
    [sections, viewport, bucket],
  );
  const first = visible[0]?.index ?? 0;
  const last = visible.at(-1)?.index ?? 0;
  const inflight = useRef(new Set<number>());
  const enabled = online && active;
  const generation = useRef(0);
  useEffect(() => {
    const epoch = ++generation.current;
    inflight.current.clear();
    if (enabled) setCells(new Map());
    return () => {
      if (generation.current === epoch) generation.current++;
    };
  }, [enabled, load]);
  useEffect(() => {
    if (!enabled) return;
    const epoch = generation.current;
    const readers = inflight.current;
    // Prioritize the current file on a jump. Never queue all 500 requests.
    const queue = visible
      .filter((x) => !x.closed)
      .sort(
        (a, b) => Math.abs(a.index - current) - Math.abs(b.index - current),
      );
    for (const { index } of queue) {
      if (readers.size >= maxReaders) break;
      if (readers.has(index) || cells.has(index)) continue;
      readers.add(index);
      const finish = (cell: Cell) => {
        if (generation.current !== epoch) return;
        readers.delete(index);
        setCells((old) => new Map(old).set(index, cell));
      };
      void load(files[index]).then(finish, () =>
        finish({ error: diffText("Unavailable") }),
      );
    }
    // Bound memory independently of the number of changed files. The measured
    // heights remain available after evicting the actual patches.
    if (cells.size > last - first + 5) {
      setCells(
        (old) =>
          new Map([...old].filter(([n]) => n >= first - 2 && n <= last + 2)),
      );
    }
  }, [cells, files, enabled, first, last, current, visible, load]);
  const stats = useMemo(() => {
    const values = new Map<GitChange, Counts>();
    cells.forEach((cell, index) => {
      if (files[index] && "value" in cell && cell.value.kind === "patch")
        values.set(files[index], cell.value);
    });
    return values;
  }, [cells, files]);
  // Only publish complete results. No extra reads or prefetch for the composer.
  const totals = useMemo(() => {
    if (!files.length || stats.size !== files.length) return;
    let additions = 0, deletions = 0;
    for (const item of stats.values()) {
      additions += item.additions;
      deletions += item.deletions;
    }
    return { additions, deletions };
  }, [files, stats]);
  useEffect(() => {
    if (enabled) onTotals?.(totals);
  }, [enabled, totals, onTotals]);
  const currentFile = files[current] ?? files[0];
  if (!currentFile) return null;
  const bottom = sections.at(-1)!;
  const end = visible.at(-1) ?? bottom;
  const total = bottom.top + Math.max(bottom.height, viewport);
  const sticky: number[] = [];
  const children: React.ReactNode[] = [
    <View key="before" style={{ height: visible[0]?.top ?? 0 }} />,
  ];
  function toggle(index: number) {
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }
  for (const section of visible) {
    const { index, closed, top, height } = section;
    const file = files[index],
      cell = cells.get(index);
    sticky.push(children.length);
    children.push(
      <View
        key={"head-" + index}
        testID={"git-continuous-header-" + index}
        style={s.header}
      >
        <DocumentTitle testID={"git-continuous-collapse-" + index}
          singleID={"git-continuous-single-" + index}
          expanded={!closed} disabled={!enabled} path={file.path} status={file.status}
          label={(closed ? diffText("Expand file") : diffText("Collapse file")) + " " + areas[file.area] + " " + file.path}
          singleLabel={diffText("Single file") + " " + file.path}
          additions={stats.get(file)?.additions ?? NaN}
          deletions={stats.get(file)?.deletions ?? NaN}
          onSingle={() => openSingle(file)}
          onPress={() => {
            if (!closed && top < offset.current) position(top, true);
            toggle(index);
          }} />
      </View>,
    );
    if (closed) continue;
    children.push(
      <View
        key={"body-" + index}
        testID={"git-continuous-file-" + index}
        // React Native Web registers the resize observer only at mount.
        // Measure on every load, but never persist placeholder heights.
        onLayout={(event) => {
          if (!cell) return;
          const size = Math.ceil(event.nativeEvent.layout.height);
          if (size > 0 && size !== height - headerHeight)
            setHeights(prev => prev.get(index) === size ? prev : new Map(prev).set(index,size));
        }}
      >
        {!cell ? (
          <View style={[s.wait, { height: height - headerHeight }]}>
            {enabled && <ActivityIndicator />}
          </View>
        ) : "error" in cell ? (
          <View style={s.error}>
            <Text style={[s.name, s.label]}>{cell.error}</Text>
            <Pressable
              accessibilityRole="button"
              disabled={!enabled}
              style={s.control}
              onPress={() =>
                setCells((prev) => {
                  const next = new Map(prev);
                  next.delete(index);
                  return next;
                })
              }
            >
              <Text style={s.link}>{diffText("Retry")}</Text>
            </Pressable>
          </View>
        ) : (
          render(file, cell, {
            index,
            wrap,
            y: bucket - top - headerHeight,
            height: viewport,
          })
        )}
      </View>,
    );
  }
  children.push(
    <View
      key="after"
      style={{ height: Math.max(0, total - end.top - end.height) }}
    />,
  );
  return (
    <View style={s.body}>
      <View style={s.tools}>
        <Pressable accessibilityRole="button" accessibilityLabel="选择变更范围" onPress={listChanges}
          style={{flexDirection:"row",alignItems:"center",gap:6,minHeight:32,paddingHorizontal:6}}>
          <Text style={s.area}>全部变更</Text>
          <Glyph name="chevron-right" size={12} color={s.area.color}/>
        </Pressable>
        {totals && <DiffStat {...totals} />}
        <View style={{flex:1}} />
        <Pressable accessibilityRole="button" accessibilityLabel="刷新 Git 变更"
          style={s.iconButton} onPress={refresh} disabled={!enabled}>
          <Glyph name="refresh-cw" size={15} color={s.area.color} />
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="差异显示选项" accessibilityState={{expanded:options}}
          testID="git-continuous-options" style={s.iconButton} onPress={()=>setOptions(!options)}>
          <Glyph name="ellipsis" color={s.area.color} />
        </Pressable>
      </View>
      {options && <View style={s.tools}>
        <Text style={[s.area,{marginLeft:6}]}>当前文件 {current+1} / {files.length}</Text>
        <Pressable testID="git-continuous-wrap" accessibilityRole="button"
          accessibilityState={{ selected: wrap }} style={s.control}
          onPress={() => setWrap(v => !v)}>
          <Text style={s.link}>{wrap ? diffText("Wrap") + " ✓" : diffText("No wrap")}</Text>
        </Pressable>
      </View>}
      {switching && enabled && (
        <SwitchFile
          files={files}
          stats={stats}
          file={currentFile}
          areas={areas}
          close={() => setSwitching(false)}
          choose={(file) => {
            const index = files.indexOf(file);
            if (index < 0) return;
            if (folded.has(index)) toggle(index);
            position(sections[index].top, true);
          }}
        />
      )}
      <ScrollView
        ref={scroll}
        testID="git-continuous-scroll"
        style={s.body}
        stickyHeaderIndices={sticky}
        scrollEventThrottle={32}
        onLayout={(event) => {
          const size = event.nativeEvent.layout.height;
          if (size > 0) setViewport(size);
        }}
        onScroll={(event) => position(event.nativeEvent.contentOffset.y)}
      >
        {children}
      </ScrollView>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={diffText("Jump to file")}
        disabled={!enabled}
        testID="git-continuous-jump"
        style={({ pressed }) => [s.floating, pressed && { opacity: 0.7 }]}
        onPress={() => setSwitching(true)}
      >
        <Glyph name="folder-tree" size={20} color={s.glyph.color} />
      </Pressable>
    </View>
  );
}
const useStyles = themedStyles((c) => ({
  body: { flex: 1, minHeight: 0, minWidth: 0 },
  glyph: {color:c.ink},
  floating: {
    position: "absolute",
    bottom: 40,
    right: 16,
    height: 56,
    width: 56,
    borderRadius: 28,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 4,
    backgroundColor: c.bubble,
    boxShadow: "0 2px 8px rgba(0,0,0,.14)",
  },
  name: {color:c.ink,fontSize:14},
  label: {flex:1,minWidth:0},
  iconButton:{width:32,height:32,alignItems:"center",justifyContent:"center"},
  tools: {
    borderBottomWidth:1,borderColor:c.dark?"#2F3534":"#ececf1",
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 6,
  },
  control: {
    minWidth: 44,
    minHeight: 32,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  link: { fontSize: 13, color: c.link, fontWeight: "500" },
  header: { height: headerHeight, backgroundColor:c.canvas },
  area: { flexShrink: 2, fontSize: 12, lineHeight: 16, color: c.muted },
  jump: { flexDirection: "row", alignItems: "center", gap: 7 },

  wait: { alignItems: "center", justifyContent: "center" },
  error: {
    minHeight: 60,
    paddingHorizontal: 12,
    backgroundColor: c.warning,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
}));
