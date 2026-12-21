import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type {
  GestureResponderEvent,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollView,
} from "react-native";
import type { ChatMessage } from "../../../src/shared/types";
import {
  mountedHistoryStart,
  turnWindowStart,
  type useRemoteHistory,
} from "./historyWindow";
import { createReadingAnchor } from "./scrollAnchor";

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;
interface Options {
  messages: ChatMessage[];
  online: boolean;
  history?: Pick<
    ReturnType<typeof useRemoteHistory>,
    "hasOlder" | "loadingOlder" | "loadOlder"
  >;
}
type Owner = "follow" | "gesture" | "read" | "detail";
const HISTORY_EDGE = 96;

function createViewport(
  web: boolean,
  scroll: RefObject<ScrollView | null>,
  setFirst: (id: string | null) => void,
  setDetached: (detached: boolean) => void,
) {
  let current: Options;
  let start = 0,
    inset = 0,
    top = 0;
  let owner: Owner = "follow";
  let height = 0,
    viewport = 0,
    offset = 0;
  let intent = 0,
    loading = false;
  let frame: number | undefined;
  let releasePending = false,
    releasedAtEnd = false;
  let compacting = false;
  let contact: { x: number; y: number } | undefined;
  let detailHeight = 0;
  const anchor = createReadingAnchor(web, schedule);
  const limit = () => Math.max(0, height - viewport);
  const atEnd = () => limit() - offset <= (web ? 2 : 1);
  const element = () =>
    web ? (scroll.current as unknown as HTMLElement | null) : null;

  function capture(pin?: string) {
    anchor.capture(current.messages, start, offset, top, inset, pin);
  }

  function latest() {
    intent++;
    if (!web && start < turnWindowStart(current.messages)) compacting = true;
    owner = "follow";
    releasePending = false;
    anchor.clear();
    setDetached(false);
    setFirst(null);
    schedule();
  }

  function read() {
    owner = "read";
    setFirst(current.messages[start]?.id ?? null);
    setDetached(true);
    capture();
  }

  function older() {
    const { messages, history, online } = current;
    if (loading || history?.loadingOlder) return;
    const request = ++intent;
    function reveal(first: string) {
      if (request !== intent || owner === "gesture") return;
      // Snapshot at the actual merge, after any intervening user movement.
      capture();
      owner = "read";
      setDetached(true);
      setFirst(first);
    }
    if (start) reveal(messages[turnWindowStart(messages, start)].id);
    else if (online && history?.hasOlder) {
      loading = true;
      void history.loadOlder(reveal).finally(() => {
        loading = false;
      });
    }
  }

  function finishGesture(end: boolean) {
    if (end) latest();
    else {
      read();
      if (offset <= HISTORY_EDGE) older();
    }
  }

  // One owner, one correction per frame. The enclosing layout owns safe area,
  // keyboard and composer padding. Only consume its measured scroll range.
  function reconcile() {
    frame = undefined;
    const node = element();
    if (node) {
      viewport = node.clientHeight;
      height = node.scrollHeight;
      offset = node.scrollTop;
      top = node.getBoundingClientRect().top;
    }
    if (!scroll.current || viewport <= 0 || height <= 0 || compacting) return;
    if (owner === "gesture") {
      if (!releasePending) return;
      releasePending = false;
      finishGesture(releasedAtEnd || atEnd());
      return;
    }
    // Native onLayout can arrive after the next JS frame. Keep the disclosure
    // pinned until its actual content size arrives.
    if (owner === "detail" && !web && detailHeight === height) return;
    const target = owner === "follow" ? limit() : anchor.project(offset, top);
    const y = Math.min(limit(), Math.max(0, target));
    if (Math.abs(y - offset) > 0.5) {
      offset = y;
      scroll.current.scrollTo({ y, animated: false });
    }
    if (owner === "detail") {
      if (atEnd()) latest();
      else read();
    }
  }

  function schedule() {
    if (frame === undefined) frame = requestAnimationFrame(reconcile);
  }

  function begin() {
    releasePending = false;
    releasedAtEnd = false;
    compacting = false;
    owner = "gesture";
    setFirst(current.messages[start]?.id ?? null);
  }

  function update(event: ScrollEvent) {
    const n = event.nativeEvent;
    viewport = n.layoutMeasurement.height;
    height = n.contentSize.height;
    offset = n.contentOffset.y;
  }

  function onScroll(event: ScrollEvent) {
    const previous = offset;
    const n = event.nativeEvent;
    if (n.layoutMeasurement.height <= 0) return;
    if (owner === "gesture") {
      update(event);
      setDetached(!atEnd());
      return;
    }
    // Native programmatic scroll, bounce and resize events are not gestures.
    // Web also scrolls via keyboard, scrollbar and accessibility actions.
    if (
      !web ||
      owner === "detail" ||
      Math.abs(previous - n.contentOffset.y) < 0.5
    )
      return;
    if (
      n.contentSize.height !== height ||
      n.layoutMeasurement.height !== viewport ||
      (previous > limit() && n.contentOffset.y >= limit() - 1)
    ) {
      schedule();
      return;
    }
    update(event);
    if (atEnd()) latest();
    else read();
  }

  function toggle(id: string) {
    owner = "detail";
    detailHeight = height;
    releasePending = false;
    compacting = false;
    setFirst(current.messages[start]?.id ?? null);
    capture(id);
    schedule();
  }

  function endTouch() {
    contact = undefined;
    if (owner !== "gesture") return;
    releasePending = true;
    schedule();
  }

  return {
    rows: { register: anchor.register, measure: anchor.measure, toggle },
    latest,
    older,
    commit(
      props: Options,
      first: string | null,
      index: number,
      headerInset: number,
    ) {
      const head = current?.messages[start]?.id;
      current = props;
      inset = headerInset;
      start = index;
      const next = props.messages[index]?.id;
      if (first !== null && next !== first) latest();
      else if (head !== next) schedule();
    },
    mount() {
      const node = element();
      const onWheel = (event: WheelEvent) => {
        if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX))
          return;
        begin();
        releasePending = true;
        schedule();
      };
      // Position changes are accounted for by the message anchor exactly once.
      if (node) node.style.overflowAnchor = "none";
      node?.addEventListener("wheel", onWheel, { passive: true });
      return () => {
        intent++;
        node?.removeEventListener("wheel", onWheel);
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
      };
    },
    onHistoryLayout({ nativeEvent: { layout } }: LayoutChangeEvent) {
      if (!web) top = layout.y;
      schedule();
    },
    events: {
      scrollEventThrottle: 1,
      onLayout({ nativeEvent: { layout } }: LayoutChangeEvent) {
        viewport = layout.height;
        schedule();
      },
      onContentSizeChange(_width: number, h: number) {
        // Do not target the old expanded range before native layout catches up.
        compacting = false;
        height = h;
        schedule();
      },
      onScroll,
      onScrollBeginDrag: begin,
      onScrollEndDrag(e: ScrollEvent) {
        if (owner !== "gesture") return;
        update(e);
        releasedAtEnd = atEnd();
        releasePending = true;
        schedule();
      },
      onMomentumScrollBegin() {
        releasePending = false;
      },
      onMomentumScrollEnd(e: ScrollEvent) {
        if (owner !== "gesture") return;
        update(e);
        finishGesture(releasedAtEnd || atEnd());
      },
      ...(web && {
        onTouchStart({ nativeEvent }: GestureResponderEvent) {
          const t = nativeEvent.touches[0];
          contact =
            t && nativeEvent.touches.length === 1
              ? { x: t.pageX, y: t.pageY }
              : undefined;
        },
        onTouchMove({ nativeEvent }: GestureResponderEvent) {
          const t = nativeEvent.touches[0];
          if (!contact || !t || nativeEvent.touches.length !== 1) return;
          if (Math.abs(t.pageY - contact.y) > Math.abs(t.pageX - contact.x))
            begin();
        },
        onTouchEnd: endTouch,
        onTouchCancel: endTouch,
      }),
    },
  };
}

export function useConversationScroll(
  props: Options,
  web: boolean,
  headerInset: number,
) {
  const scroll = useRef<ScrollView | null>(null);
  const [first, setFirst] = useState<string | null>(null);
  const [detached, setDetached] = useState(false);
  const [driver] = useState(() =>
    createViewport(web, scroll, setFirst, setDetached),
  );
  const start = mountedHistoryStart(props.messages, first);
  useLayoutEffect(driver.mount, [driver]);
  useLayoutEffect(() => {
    driver.commit(props, first, start, headerInset);
  });
  const { rows, events, onHistoryLayout, older, latest } = driver;
  return {
    rows,
    events,
    onHistoryLayout,
    older,
    latest,
    scroll,
    start,
    detached,
  };
}
