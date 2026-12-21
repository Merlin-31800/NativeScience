import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Page, Part, Point, Quad, Snapshot, RequestFor } from '@shared/paperReader'
import { Client, message } from './client'
import { box, hit, invert, position, project, selection, trace, whole, type Endpoint } from './geometry'
import { Minus, Plus, RotateCw, ChevronLeft, ChevronRight, Scan } from 'lucide-react'

type Rotation = RequestFor<'getPage'>['rotation']
type Tile = { page: Page; url: string }
type Slot = { n: number; top: number; height: number; width: number; scale: number }
type Location = { snapshot?: Snapshot; n: number; index?: number }
export type Target = Location & { key: string }
type Props = {
  begin: (append: boolean) => void
  client: Client
  target?: Target
  pick?: Snapshot
  select: (parts: Part[], append?: boolean) => void
  notify: (s: string) => void
  cancel: () => void
  nav: boolean
  go: (n: number) => void
  dismiss: () => void
}
type Drag = { id: number; start?: Endpoint; page0: number; point: Point; x: number; y: number; area: boolean }
const status = {
  ready: '',
  restricted: '仅可阅读',
  visual: '无可用文本层 · 视觉模型未配置',
  mixed: '部分覆盖 · 视觉模型未配置',
  blank: '已确认空白页',
}
const Paper = memo(function Paper({ tile, keyboard }: { tile: Tile; keyboard: (p: Part) => void }) {
  const { page, url } = tile
  const [index, setIndex] = useState(0)
  const b = page.blocks[index]
  const focus = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (document.activeElement === focus.current)
      focus.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [index])
  const visual = page.state === 'visual'
  return (
    <>
      <img draggable={false} alt={'第 ' + (page.page0 + 1) + ' 页'} src={url} />
      {page.state !== 'restricted' && (visual || b) && (
        <button
          ref={focus}
          className="pr-hit"
          aria-label={visual ? '选整页区域' : b.text ? '第 ' + (index + 1) + ' 个原文块' : '图像区域'}
          title="方向键切换原文，Enter 选择"
          style={visual ? { inset: 0 } : position(page, b.quad)}
          onClick={(e) => {
            if (e.detail === 0)
              keyboard(visual ? { kind: 'region', page0: page.page0, rect: [0, 0, 1, 1] } : whole(page.page0, b))
          }}
          onKeyDown={(e) => {
            if (!visual && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
              e.preventDefault()
              setIndex((index + (/Down|Right/.test(e.key) ? 1 : -1) + page.blocks.length) % page.blocks.length)
            }
          }}
        />
      )}
      {status[page.state] && (
        <small role="status" className="pr-state">
          {status[page.state]}
        </small>
      )}
    </>
  )
})
function useTile(
  client: Client,
  n: number,
  scale: number,
  rotation: Rotation,
  onReady: (tile: Tile) => void,
  thumb = false,
) {
  const [tile, setTile] = useState<Tile>(),
    [error, setError] = useState(''),
    [retry, setRetry] = useState(0)
  const ready = useRef(onReady)
  ready.current = onReady
  useLayoutEffect(() => {
    const ac = new AbortController()
    let url = ''
    setError('')
    setTile(undefined)
    client
      .run('getPage', { page0: n, scale, rotation }, ac.signal)
      .then(async (page) => {
        if (ac.signal.aborted) return
        // Validate the original PNG without waiting for Chromium's next compositor frame.
        // A hidden window can delay HTMLImageElement.decode() by two seconds.
        const blob = new Blob([new Uint8Array(page.png)], { type: 'image/png' })
        const decoded = await createImageBitmap(blob)
        decoded.close()
        if (ac.signal.aborted) return
        url = URL.createObjectURL(blob)
        const tile = { url, page: { ...page, png: new Uint8Array(), blocks: thumb ? [] : page.blocks } }
        setTile(tile)
        ready.current(tile)
      })
      .catch((e) => {
        if (!ac.signal.aborted) setError(message(e))
      })
    return () => {
      ac.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [client, n, scale, rotation, retry])
  return { tile, error, retry: () => setRetry((i) => i + 1) }
}
function Flash({ page, q, since }: { page: Page; q: Quad; since: number }) {
  const [delay] = useState(() => 1500 - (performance.now() - since))
  return <i className="pr-flash" style={{ ...position(page, q), animationDelay: delay + 'ms' }} />
}
function Sheet({
  since,
  slot,
  rotation,
  client,
  register,
  pick,
  flash,
  rubber,
  go,
  keyboard,
}: {
  since: number
  slot: Slot
  rotation: Rotation
  client: Client
  register: (n: number, t?: Tile) => void
  pick?: Snapshot
  flash?: Snapshot
  rubber?: Quad[]
  go: (n: number) => void
  keyboard: (p: Part) => void
}) {
  const { n, scale, top, width, height } = slot
  const { tile, error, retry } = useTile(client, n, scale, rotation, (t) => register(n, t))
  useLayoutEffect(() => () => register(n), [n, scale, rotation])
  const marks = flash || pick
  return (
    <div className="pr-sheet" data-page={n} style={{ top, width, height }}>
      {tile ? (
        <>
          <Paper tile={tile} keyboard={keyboard} />
          {marks?.fragments.map(
            (f, i) =>
              f.frame.page0 === n &&
              (flash ? (
                <Flash key={since + '-' + i} page={tile.page} q={f.quad} since={since} />
              ) : (
                <i key={i} className="pr-pick" style={position(tile.page, f.quad)} />
              )),
          )}
          {rubber?.map((q, i) => (
            <i key={i} className="pr-pick" style={position(tile.page, q)} />
          ))}
        </>
      ) : (
        <div className="pr-placeholder" role="status">
          第 {n + 1} 页 · {error || '正在加载…'}
          {error && (
            <>
              <button onClick={retry}>重试</button>
              {n + 1 < client.doc!.pages && <button onClick={() => go(n + 1)}>跳过</button>}
            </>
          )}
        </div>
      )}
      <small className="pr-folio">{n + 1}</small>
    </div>
  )
}
function Thumb({
  client,
  n,
  active,
  go,
}: {
  client: Client
  n: number
  active: boolean
  go: (n: number) => void
}) {
  const ref = useRef<HTMLButtonElement>(null),
    [visible, set] = useState(false)
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => set(e.isIntersecting))
    io.observe(ref.current!)
    return () => io.disconnect()
  }, [])
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <button ref={ref} aria-current={active} aria-label={'第 ' + (n + 1) + ' 页'} onClick={() => go(n)}>
      <span>{visible && <Mini client={client} n={n} />}</span>
      {n + 1}
    </button>
  )
}
function messageView(error: string) {
  return error + ' · 重试'
}
function Mini({ client, n }: { client: Client; n: number }) {
  const { tile, error, retry } = useTile(client, n, 0.15, 0, () => {}, true)
  return tile ? (
    <img alt="" draggable={false} src={tile.url} />
  ) : error ? (
    <span
      role="status"
      onClick={(e) => {
        e.stopPropagation()
        retry()
      }}
    >
      {messageView(error)}
    </span>
  ) : null
}
export default function Viewport({
  begin,
  client,
  target,
  pick,
  select,
  notify,
  cancel,
  nav,
  go,
  dismiss,
}: Props) {
  const { pages, extract } = client.doc!
  const scroller = useRef<HTMLDivElement>(null),
    tiles = useRef(new Map<number, Tile>()),
    drag = useRef<Drag | undefined>(undefined)
  const [zoom, setZoom] = useState(100),
    [rotation, rotate] = useState<Rotation>(0)
  const [size, resize] = useState({ width: 0, height: 0, dpr: 1 }),
    [scroll, track] = useState(0)
  const [dimensions, measure] = useState<Record<number, Point>>({})
  const [area, region] = useState(false),
    [columns, continuation] = useState(false),
    [margins, include] = useState(false),
    [append, add] = useState(false)
  const [rubber, draw] = useState<Record<number, Quad[]>>()
  const [pan, scrollMode] = useState(false)
  const flashStart = useRef(0)
  const [flash, light] = useState<Snapshot>(),
    [epoch, changed] = useState(0)
  const frame = useRef(0),
    last = useRef<Point>([0, 0])
  const stop = () => {
    cancel()
    light(undefined)
  }
  const done = () => {
    cancelAnimationFrame(frame.current)
    drag.current = undefined
    draw(undefined)
  }
  useLayoutEffect(() => {
    const el = scroller.current!
    const read = () => resize({ width: el.clientWidth, height: el.clientHeight, dpr: devicePixelRatio })
    const ro = new ResizeObserver(read)
    ro.observe(el)
    read()
    window.addEventListener('resize', read)
    window.addEventListener('blur', done)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', read)
      window.removeEventListener('blur', done)
      cancelAnimationFrame(frame.current)
    }
  }, [])
  const width = (Math.max(120, Math.min(800, size.width - 28)) * zoom) / 100
  const slots = useMemo(() => {
    let y = 18
    return Array.from({ length: pages }, (_, n) => {
      let [w, h] = dimensions[n] || [600, 800]
      if (rotation % 180) [w, h] = [h, w]
      const height = (width * h) / w
      const scale = Math.max(
        0.05,
        Math.min(8, Math.sqrt(5500000 / (w * h)), Math.round((width / w) * size.dpr * 1000) / 1000),
      )
      const slot = { top: y, width, height, n, scale }
      y += height + 28
      return slot
    })
  }, [pages, width, dimensions, rotation, size.dpr])
  const current = Math.max(
    0,
    slots.findLastIndex((s) => s.top <= scroll + size.height * 0.32),
  )
  const previous = useRef({ slots, rotation, size })
  useLayoutEffect(() => {
    const el = scroller.current!,
      old = previous.current
    previous.current = { slots, rotation, size }
    if (!old.size.width) return
    const x = old.size.width * 0.5,
      y = old.size.height * 0.32
    const before =
      old.slots[
        Math.max(
          0,
          old.slots.findLastIndex((s) => s.top <= scroll + y),
        )
      ]
    const after = slots[before.n]
    let u = before.width <= old.size.width ? 0.5 : (el.scrollLeft + x - 10) / before.width,
      v = (scroll + y - before.top) / before.height
    if (rotation !== old.rotation) {
      ;[u, v] = [1 - v, u]
      done()
    }
    el.scrollTop = after.top + after.height * v - size.height * 0.32
    el.scrollLeft = width * u + 10 - size.width * 0.5
    track(el.scrollTop)
  }, [slots, rotation, size])
  const register = (n: number, t?: Tile) => {
    if (!t) {
      tiles.current.delete(n)
      return
    }
    const p = t.page
    let w = (p.view[2] - p.view[0]) * p.userUnit,
      h = (p.view[3] - p.view[1]) * p.userUnit
    if (p.rotate % 180) [w, h] = [h, w]
    tiles.current.set(n, t)
    measure((d) => (d[n]?.[0] === w && d[n]?.[1] === h ? d : { ...d, [n]: [w, h] }))
    changed((x) => x + 1)
  }
  const thumbs = useMemo(
    () =>
      nav &&
      Array.from({ length: pages }, (_, n) => (
        <Thumb key={n} client={client} n={n} active={current === n} go={go} />
      )),
    [pages, nav, client, current, go],
  )
  const placed = useRef<string | undefined>(undefined),
    started = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (!target) {
      light(undefined)
      return
    }
    const el = scroller.current!,
      { key, n, snapshot, index = 0 } = target,
      s = slots[n]
    if (!s || !size.width) return
    if (placed.current !== key) {
      placed.current = key
      light(undefined)
      el.focus({ preventScroll: true })
      el.scrollTo(0, s.top - 12)
      track(el.scrollTop)
    }
    const tile = tiles.current.get(n)
    if (!snapshot || !tile || started.current === key) return
    const q = snapshot.fragments[index].quad
    const [x, y] = project(tile.page, [(q[0][0] + q[2][0]) / 2, (q[0][1] + q[2][1]) / 2])
    el.scrollTo(width * x + 10 - size.width * 0.5, s.top + s.height * y - size.height * 0.32)
    track(el.scrollTop)
    started.current = key
    flashStart.current = performance.now()
    light(snapshot)
    notify('')
  }, [target, epoch, slots, size])
  useEffect(() => {
    if (!flash) return
    const t = setTimeout(() => light(undefined), Math.max(0, 2000 - (performance.now() - flashStart.current)))
    return () => clearTimeout(t)
  }, [flash, target?.key])
  function at(x: number, y: number, n?: number) {
    const el = scroller.current!
    const sheet =
      n === undefined
        ? document.elementFromPoint(x, y)?.closest<HTMLElement>('.pr-sheet')
        : el.querySelector<HTMLElement>('[data-page="' + n + '"]')
    if (!sheet || !el.contains(sheet)) return
    const tile = tiles.current.get(Number(sheet.dataset.page))
    if (!tile) return
    const r = sheet.getBoundingClientRect()
    const pt = invert(tile.page, [(x - r.left) / r.width, (y - r.top) / r.height])
    return { pt, page: tile.page }
  }
  const choose = React.useCallback(
    (p: Part) => {
      if (
        p.kind === 'block' &&
        !margins &&
        tiles.current.get(p.page0)?.page.blocks.some((b) => b.blockId === p.blockId && b.kind === 'margin')
      ) {
        begin(false)
        notify('请开启页眉页脚再选')
        return
      }
      select([p], append)
      add(false)
    },
    [select, append, margins, begin, notify],
  )
  function down(e: React.PointerEvent<HTMLDivElement>) {
    stop()
    if (!extract || (pan && e.pointerType === 'touch') || e.button !== 0 || drag.current || !e.isPrimary) return
    // Scrollbar drags and kinetic scroll must leave the current excerpt intact.
    const viewport = e.currentTarget.getBoundingClientRect()
    if (
      e.clientX >= viewport.left + e.currentTarget.clientWidth ||
      e.clientY >= viewport.top + e.currentTarget.clientHeight
    )
      return
    const a = at(e.clientX, e.clientY)
    begin(append)
    if (!a) return
    const start = hit(a.page, a.pt),
      isArea = area || a.page.state === 'visual' || start?.block.kind === 'figure'
    if (!start && !isArea) {
      notify('未命中明确文字，请手动框选')
      return
    }
    e.preventDefault()
    e.currentTarget.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = {
      start,
      id: e.pointerId,
      point: a.pt,
      page0: a.page.page0,
      area: isArea,
      x: e.clientX,
      y: e.clientY,
    }
  }
  function move(e: React.PointerEvent) {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    last.current = [e.clientX, e.clientY]
    const el = scroller.current!
    function tick() {
      if (!drag.current || !d) return
      const [x, y] = last.current,
        r = el.getBoundingClientRect()
      const delta = (z: number, a: number, b: number) => (z < a + 28 ? -16 : z > b - 28 ? 16 : 0)
      const dx = delta(x, r.left, r.right),
        dy = delta(y, r.top, r.bottom)
      if (dx || dy) {
        el.scrollBy(dx, dy)
        frame.current = requestAnimationFrame(tick)
      }
      const a = at(x, y, d.area ? d.page0 : undefined)
      if (!a) return
      if (d.area) {
        const [l, b, u, t] = box(d.point, a.pt)
        draw({
          [d.page0]: [
            [
              [l, b],
              [u, b],
              [u, t],
              [l, t],
            ],
          ],
        })
      } else {
        const end = hit(a.page, a.pt, true)
        draw(
          end && d.start
            ? trace(
                [...tiles.current.values()].map((t) => t.page),
                d.start,
                end,
                columns,
                margins,
              )
            : undefined,
        )
      }
    }
    cancelAnimationFrame(frame.current)
    tick()
  }
  function up(e: React.PointerEvent) {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    done()
    const r = scroller.current!.getBoundingClientRect()
    const a = at(
      Math.max(r.left + 1, Math.min(e.clientX, r.right - 10)),
      Math.max(r.top + 1, Math.min(e.clientY, r.bottom - 10)),
      d.area ? d.page0 : undefined,
    )
    if (!a) {
      notify('请等待页面就绪后在原文上结束选择')
      return
    }
    const dx = Math.abs(e.clientX - d.x),
      dy = Math.abs(e.clientY - d.y)
    if (dx + dy < 4 && d.start?.block.kind === 'margin' && !margins) {
      notify('请开启页眉页脚再选')
      return
    }
    if (dx + dy < 4 && d.start && !area) {
      choose(whole(d.page0, d.start.block))
      return
    }
    if (d.area) {
      if (dx < 4 || dy < 4) {
        notify('请拖出区域，或用键盘选择整页')
        return
      }
      choose({ kind: 'region', page0: d.page0, rect: box(d.point, a.pt) })
      return
    }
    const end = hit(a.page, a.pt, true)
    if (!d.start || !end) {
      notify('请选择可核验的文字或表格')
      return
    }
    try {
      let parts = selection(d.start, end, columns, margins)
      if (parts.length > 1 && parts.every((p) => p.kind === 'table')) {
        const c = d.start.block.cell!,
          k = end.block.cell!
        const cells = a.page.blocks.filter((b) => b.cell?.tableId === c.tableId).map((b) => b.cell!)
        const row = c.row === k.row
        const axis = row ? 'col' : 'row'
        if (
          Math.min(c[axis], k[axis]) === 0 &&
          Math.max(c[axis], k[axis]) === Math.max(...cells.map((v) => v[axis]))
        )
          parts = [
            { kind: 'table', page0: d.page0, tableId: c.tableId, ...(row ? { row: c.row } : { col: c.col }) },
          ]
      }
      select(parts, append)
      add(false)
    } catch (err) {
      notify((err as Error).message)
    }
  }
  const end = slots[slots.length - 1]
  return (
    <>
      {nav && (
        <nav aria-label="缩略图">
          <button onClick={dismiss}>收起目录</button>
          {thumbs}
        </nav>
      )}
      <section className="pr-view">
        <div className="pr-bar">
          <button aria-label="上一页" disabled={!current} onClick={() => go(current - 1)}>
            <ChevronLeft />
          </button>
          <span aria-live="polite">
            {current + 1} / {pages}
          </span>
          <button aria-label="下一页" disabled={current === pages - 1} onClick={() => go(current + 1)}>
            <ChevronRight />
          </button>
          <button aria-label="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}>
            <Minus />
          </button>
          <button title="恢复适宽" onClick={() => setZoom(100)}>
            {zoom}%
          </button>
          <button aria-label="放大" disabled={zoom >= 200} onClick={() => setZoom(zoom + 25)}>
            <Plus />
          </button>
          <button aria-label="顺时针旋转" onClick={() => rotate(((rotation + 90) % 360) as Rotation)}>
            <RotateCw />
          </button>
          {extract && (
            <>
              <button className="pr-touch" aria-pressed={pan} onClick={() => scrollMode(!pan)}>
                {pan ? '触摸滚动' : '触摸选取'}
              </button>
              <button
                aria-pressed={area}
                onClick={() => {
                  region(!area)
                  scrollMode(false)
                }}
              >
                <Scan />
                框选
              </button>
              <button aria-pressed={columns} onClick={() => continuation(!columns)}>
                {columns ? '续栏' : '锁栏'}
              </button>
              <button aria-pressed={margins} onClick={() => include(!margins)}>
                页眉页脚
              </button>
              {pick && (
                <button aria-pressed={append} onClick={() => add(!append)}>
                  追加
                </button>
              )}
            </>
          )}
        </div>
        <div
          ref={scroller}
          data-pan={pan || !extract}
          className="pr-scroll"
          tabIndex={0}
          aria-label="连续阅读"
          onScroll={(e) => track(e.currentTarget.scrollTop)}
          onWheel={stop}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={done}
          onLostPointerCapture={done}
          onKeyDown={(e) => {
            if (e.key === 'Escape') done()
            if (/^(Page|Arrow|Home|End| )/.test(e.key)) stop()
          }}
        >
          <div
            style={{
              width: width + 20,
              minWidth: '100%',
              height: end.top + end.height + size.height * 0.5,
              position: 'relative',
            }}
          >
            {!!size.width &&
              slots
                .filter((s) => s.top + s.height > scroll - 160 && s.top < scroll + size.height + 200)
                .map((s) => (
                  <Sheet
                    since={flashStart.current}
                    key={s.n}
                    slot={s}
                    rotation={rotation}
                    client={client}
                    register={register}
                    pick={pick}
                    flash={flash}
                    rubber={rubber?.[s.n]}
                    go={go}
                    keyboard={choose}
                  />
                ))}
          </div>
        </div>
      </section>
    </>
  )
}
