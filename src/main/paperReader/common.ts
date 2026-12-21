import { createHash } from 'node:crypto'
import type { PaperError } from '../../shared/paperReader'
export const hash = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex')
export class Fault extends Error {
  constructor(
    public code: PaperError,
    public currentRev?: number,
  ) {
    super(code)
  }
}
export function fail(code: PaperError, rev?: number): never {
  throw new Fault(code, rev)
}
export const messages: Record<PaperError, string> = {
  INVALID: '请求格式错误，请更新阅读器',
  DENIED: '没有此操作权限，请返回资料库',
  EXPIRED: '授权已失效，请重新打开',
  CHANGED: '文件已变化，请重新打开核对版本',
  PASSWORD: '请输入密码',
  BAD_PASSWORD: '密码错误，请重试',
  DAMAGED: '文档损坏或格式无效，请重新导入',
  BAD_PAGE: '页面解析失败，请重试或跳过',
  LIMIT: '超出限制，请缩小范围或降低分辨率',
  BUSY: '队列或写锁正忙，请稍后重试',
  TIMEOUT: '操作超时，请重试',
  CANCELLED: '操作已取消',
  NOT_READY: '请先加载所选页或重新选择',
  AMBIGUOUS: '无法唯一定位，请手动框选或重绑',
  CONFLICT: '版本冲突，请比较最新笔记后另存或重试',
  REPLAY: '操作编号重复，请核对后重试',
  REPAIR: '记录异常，已停止写入，请备份后修复',
  IO: '本机操作失败，请保留草稿并检查存储后重试',
  VISION_UNAVAILABLE: '视觉模型未配置',
  UNSUPPORTED: '本机组件不可用，请检查安装',
}
export function check(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason
}
export const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' })
export function graphemes(text: string) {
  return Array.from(segmenter.segment(text), (x) => x.segment)
}
export const omissionMarker = '〔中间内容已省略〕'
export const layout = 'native7',
  parser = '4.10.38',
  seg = 'icu' + process.versions.icu
