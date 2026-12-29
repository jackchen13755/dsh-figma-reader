/**
 * Kiwi（Figma WS 二进制协议）解码 + 报告生成。
 *
 * 输入：CDP 捕获的 data frame（zstd 压缩的 Kiwi 消息）。
 * 输出：节点 JSON + Markdown 报告（与 REST 模式等价，但零 REST API 配额）。
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { constants as zlibConstants, zstdDecompressSync } from 'node:zlib'

// 运行时从 lib/ 定位 vendored decoder：lib/index.js → ../vendor/figma-kiwi/...
const HERE = dirname(fileURLToPath(import.meta.url))
const DECODER_PATH = resolve(HERE, '../vendor/figma-kiwi/figma_decoder.js')
const KIWI_SCHEMA_PATH = resolve(HERE, '../vendor/figma-kiwi/kiwi-schema/kiwi.js')
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const require = createRequire(import.meta.url)

type AnyRecord = Record<string, any>

interface CompiledDecoder {
  decodeMessage(buf: Uint8Array): AnyRecord
  decodeNodeChange?: (bb: unknown) => KiwiNode
}

/**
 * 浏览器扩展落盘的捕获帧常见两种损坏：
 * - schema 帧前带 12 字节 `fig-wire\x01\x00\x00\x00` 头，zstd 魔数不在偏移 0；
 * - 数据帧被截断（尾包未写完），默认解压会抛 `unexpected end of file`。
 * 这里跳过前缀并从魔数处开始解压；截断时用 ZSTD_e_flush 保留已成功解出的字节。
 */
function decompressCaptureFrame(raw: Buffer): { data: Buffer; truncated: boolean } {
  const magicAt = raw.indexOf(ZSTD_MAGIC)
  const payload = magicAt > 0 ? raw.subarray(magicAt) : raw
  try {
    return { data: Buffer.from(zstdDecompressSync(payload)), truncated: false }
  } catch (err) {
    if (!(err instanceof Error) || !/unexpected end/i.test(err.message)) throw err
    const data = Buffer.from(zstdDecompressSync(payload, { finishFlush: zlibConstants.ZSTD_e_flush }))
    if (!data.length) throw err
    return { data, truncated: true }
  }
}

/** 用浏览器捕获的 schema 帧现场编译解码器，避免 Figma 协议升级后预编译 decoder 过期。 */
function compileSchemaDecoder(schemaFramePath: string): CompiledDecoder | null {
  try {
    const raw = decompressCaptureFrame(readFileSync(schemaFramePath)).data
    const kiwi = require(KIWI_SCHEMA_PATH) as {
      decodeBinarySchema(buf: Uint8Array): unknown
      compileSchema(schema: unknown): CompiledDecoder
    }
    const schema = kiwi.decodeBinarySchema(raw)
    const dec = kiwi.compileSchema(schema)
    return typeof dec.decodeMessage === 'function' ? dec : null
  } catch {
    return null
  }
}

/** 没传 schema 路径时，从捕获目录里找：清单指定 / 最新的 frame_0000_recv_*.bin。 */
function findSchemaFrame(dataFramePath: string): string | null {
  const dir = dirname(dataFramePath)
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'last_capture.json'), 'utf8')) as {
      schemaFile?: string
      dataFile?: string
    }
    if (manifest.schemaFile && (!manifest.dataFile || manifest.dataFile === dataFramePath.slice(dir.length + 1))) {
      const p = join(dir, manifest.schemaFile)
      try {
        statSync(p)
        return p
      } catch {
        // 继续找目录里的最新 schema
      }
    }
  } catch {
    // 没有清单
  }
  let best: { p: string; m: number } | null = null
  try {
    for (const f of readdirSync(dir)) {
      if (!/^frame_0000_recv_.*\.bin$/.test(f)) continue
      const p = join(dir, f)
      const m = statSync(p).mtimeMs
      if (!best || m > best.m) best = { p, m }
    }
  } catch {
    return null
  }
  return best?.p ?? null
}

/**
 * 解到一半失败时（帧比预想更残），包装 decodeNodeChange 收集已经解出的顶层节点。
 * 深度保护避免把 INSTANCE 派生数据里嵌套的 NodeChange 也当成顶层节点。
 */
function decodeNodesTolerant(dec: CompiledDecoder, bytes: Uint8Array): KiwiNode[] {
  const orig = dec.decodeNodeChange
  if (typeof orig !== 'function') return []
  const nodes: KiwiNode[] = []
  let depth = 0
  dec.decodeNodeChange = function (this: CompiledDecoder, bb: unknown) {
    if (depth > 0) return orig.call(this, bb)
    depth++
    try {
      const n = orig.call(this, bb)
      nodes.push(n)
      return n
    } finally {
      depth--
    }
  }
  try {
    dec.decodeMessage(bytes)
  } catch {
    // 保留已解出的节点
  } finally {
    dec.decodeNodeChange = orig
  }
  return nodes
}

interface KiwiGuid {
  sessionID: number | bigint
  localID: number | bigint
}

interface KiwiNode extends AnyRecord {
  guid: KiwiGuid
  parentIndex?: { guid: KiwiGuid; position?: string }
  type?: string
  name?: string
  size?: { x: number; y: number }
  transform?: { m00: number; m01: number; m02: number; m10: number; m11: number; m12: number }
  fillPaints?: Array<{ type?: string; visible?: boolean; color?: Record<string, number>; opacity?: number }>
  strokePaints?: Array<{ type?: string; visible?: boolean; color?: Record<string, number>; opacity?: number }>
  textData?: { characters?: string }
  fontName?: { family?: string; style?: string }
  fontSize?: number
}

function guidKey(g: KiwiGuid): string {
  return `${Number(g.sessionID)}:${Number(g.localID)}`
}

function rgba(paints?: KiwiNode['fillPaints']): string | null {
  if (!paints) return null
  for (const p of paints) {
    if (p.type === 'SOLID' && p.visible !== false && p.color) {
      const c = p.color
      const a = (p.opacity ?? 1) * (c.a ?? 1)
      return `rgba(${Math.round((c.r ?? 0) * 255)},${Math.round((c.g ?? 0) * 255)},${Math.round((c.b ?? 0) * 255)},${a})`
    }
  }
  return null
}

function pos(n: KiwiNode): string {
  const t: Record<string, number> = n.transform ?? {}
  const s: Record<string, number> = n.size ?? {}
  return `x=${Math.round(Number(t.m02 ?? 0))} y=${Math.round(Number(t.m12 ?? 0))} w=${Math.round(Number(s.x ?? 0))} h=${Math.round(Number(s.y ?? 0))}`
}

function fontText(n: KiwiNode): string {
  const f = n.fontName ?? {}
  return [f.family ?? '', f.style ?? '', n.fontSize != null ? `${n.fontSize}px` : ''].filter(Boolean).join(' ')
}

/** 解析单帧 Kiwi 消息，定位目标节点并构建子树报告。 */
export function decodeFrameAndBuildReport(
  dataFramePath: string,
  fileKey: string,
  nodeId: string,
  outDir: string,
  source = 'Figma WS Kiwi 二进制（零 REST API）',
  schemaFramePath?: string | null,
): { jsonPath: string; mdPath: string; nodeCount: number; messageType: string; source: string; truncated: boolean } {
  const { data: bytes, truncated } = decompressCaptureFrame(readFileSync(dataFramePath))

  // 优先用捕获附带的 schema 现场编译解码器；失败再回退 vendored 预编译 decoder。
  const decoders: CompiledDecoder[] = []
  const schemaPath = schemaFramePath ?? findSchemaFrame(dataFramePath)
  if (schemaPath) {
    const compiled = compileSchemaDecoder(schemaPath)
    if (compiled) decoders.push(compiled)
  }
  decoders.push(require(DECODER_PATH) as CompiledDecoder)

  let msg: AnyRecord | null = null
  let nodeChanges: KiwiNode[] = []
  let lastError: unknown = null
  for (const dec of decoders) {
    try {
      msg = dec.decodeMessage(bytes)
      nodeChanges = (msg.nodeChanges ?? []) as KiwiNode[]
      break
    } catch (err) {
      lastError = err
      const partial = decodeNodesTolerant(dec, bytes)
      if (partial.length > nodeChanges.length) nodeChanges = partial
    }
  }
  if (!nodeChanges.length) {
    const reason = lastError instanceof Error ? lastError.message : String(lastError)
    throw new Error(`Kiwi 帧解码失败：${reason}`)
  }
  const messageType = String(msg?.type ?? '')

  const byGuid = new Map<string, KiwiNode>()
  for (const n of nodeChanges) {
    if (n.guid) byGuid.set(guidKey(n.guid), n)
  }

  // REST 节点 id `A:B` ⇔ Kiwi guid {sessionID:A, localID:B}
  const [a, b] = nodeId.split(':')
  const targetKey = `${Number(a)}:${Number(b)}`
  const target = byGuid.get(targetKey)
  if (!target) throw new Error(`Kiwi 解码后找不到节点 ${nodeId}（共 ${nodeChanges.length} 个节点）`)

  // 子树（parentIndex.guid 指父节点）
  const children = new Map<string, KiwiNode[]>()
  for (const n of nodeChanges) {
    const p = n.parentIndex?.guid
    if (p) {
      const key = guidKey(p)
      if (!children.has(key)) children.set(key, [])
      children.get(key)!.push(n)
    }
  }
  const subtree: string[] = []
  const collect = (key: string): void => {
    subtree.push(key)
    for (const c of children.get(key) ?? []) collect(guidKey(c.guid))
  }
  collect(targetKey)

  const md: string[] = []
  md.push(`# ${target.name ?? nodeId}`)
  md.push('')
  md.push(`- 节点 ID：${nodeId}`)
  md.push(`- 类型：${target.type ?? '—'}`)
  const size: Record<string, number> = target.size ?? {}
  md.push(`- 尺寸：${Math.round(Number(size.x ?? 0))} × ${Math.round(Number(size.y ?? 0))}`)
  md.push(`- 画布坐标：${pos(target)}`)
  const bg = rgba(target.fillPaints)
  if (bg) md.push(`- 背景：${bg}`)
  if (target.stackMode) {
    md.push(
      `- 布局：${target.stackMode}，padding ${target.stackVerticalPadding ?? 0}/${target.stackPaddingRight ?? 0}/${target.stackPaddingBottom ?? 0}/${target.stackHorizontalPadding ?? 0}`,
    )
  }
  md.push('')
  md.push(`> 数据来源：${source}`)
  if (truncated) md.push('> 注意：捕获帧尾部被截断（zstd 流不完整），报告基于已成功解出的节点生成。')
  md.push('')

  // 文本
  const texts: KiwiNode[] = []
  for (const k of subtree) {
    const n = byGuid.get(k)!
    if (n.type === 'TEXT' && n.textData?.characters) texts.push(n)
  }
  if (texts.length) {
    md.push('## 文本内容')
    md.push('')
    md.push('| 文本 | 字体 | 颜色 | 位置 |')
    md.push('|---|---|---|---|')
    for (const n of texts) {
      const chars = (n.textData?.characters ?? '').replace(/\|/g, '\\|')
      md.push(`| ${chars} | ${fontText(n) || '—'} | ${rgba(n.fillPaints) || '—'} | ${pos(n)} |`)
    }
    md.push('')
  }

  // 输入框
  const inputs: KiwiNode[] = []
  for (const k of subtree) {
    const n = byGuid.get(k)!
    if (n.type === 'VECTOR' && /input/i.test(n.name ?? '')) inputs.push(n)
  }
  if (inputs.length) {
    md.push('## 输入框')
    md.push('')
    md.push('| 名称 | 尺寸 | 背景 | 描边 | 位置 |')
    md.push('|---|---|---|---|---|')
    for (const n of inputs) {
      const s: Record<string, number> = n.size ?? {}
      md.push(
        `| ${n.name ?? ''} | ${Math.round(Number(s.x ?? 0))}×${Math.round(Number(s.y ?? 0))} | ${rgba(n.fillPaints) || '—'} | ${rgba(n.strokePaints) || '—'} | ${pos(n)} |`,
      )
    }
    md.push('')
  }

  // 按钮
  const buttons: KiwiNode[] = []
  for (const k of subtree) {
    const n = byGuid.get(k)!
    if (/取消|复制卡|制新卡|button/i.test(n.name ?? '')) buttons.push(n)
  }
  if (buttons.length) {
    md.push('## 按钮')
    md.push('')
    md.push('| 名称 | 类型 | 背景 | 尺寸 |')
    md.push('|---|---|---|---|')
    for (const n of buttons) {
      const s: Record<string, number> = n.size ?? {}
      md.push(
        `| ${n.name ?? ''} | ${n.type ?? ''} | ${rgba(n.fillPaints) || '—'} | ${Math.round(Number(s.x ?? 0))}×${Math.round(Number(s.y ?? 0))} |`,
      )
    }
    md.push('')
  }

  // 图层树
  md.push('## 图层树')
  md.push('')
  md.push('```')
  const lines: string[] = []
  const tree = (key: string, depth: number): void => {
    const n = byGuid.get(key)!
    lines.push(`${'  '.repeat(depth)}${n.type ?? ''} ${n.name ?? ''} (${key}) ${pos(n)}`)
    for (const c of children.get(key) ?? []) tree(guidKey(c.guid), depth + 1)
  }
  tree(targetKey, 0)
  md.push(lines.join('\n'))
  md.push('```')
  md.push('')

  mkdirSync(outDir, { recursive: true })
  const base = `figma_${fileKey}_${nodeId.replace(':', '-')}`
  const jsonPath = join(outDir, `${base}.ws.json`)
  const mdPath = join(outDir, `${base}.ws.report.md`)
  writeFileSync(
    jsonPath,
    JSON.stringify(
      { fileKey, nodeId, node: target, descendants: subtree.map((k) => byGuid.get(k)!) },
      (_key, value) => (typeof value === 'bigint' ? Number(value) : value),
      2,
    ),
    'utf8',
  )
  writeFileSync(mdPath, md.join('\n'), 'utf8')
  return { jsonPath, mdPath, nodeCount: subtree.length, messageType, source, truncated }
}
