// 一次性补丁：builtin-shim 的 onLoad 从「import * as real + 兜底抛错」
// 改为「用 banner 的真实 require 加载真模块后直接转发」——
// 解决垫片 import * as real 被替换成自身引用（自引用 → createRequire 永远 undefined）的问题
const fs = require('fs')

const file = require('path').join(__dirname, 'build-sdk-bundle.cjs')
let s = fs.readFileSync(file, 'utf8')

const oldLines = [
  "      const lines = [`import * as real from ${JSON.stringify(mod)}`, 'export default real']",
  '      const shimmed = []',
  '      for (const n of names) {',
  "        if (n === 'default') continue",
  "        lines.push(",
  "          `export const ${n} = real.${n} ?? (() => { throw new Error('${mod}.${n} 在当前运行时不可用') })`,",
  '        )',
  '        shimmed.push(n)',
  '      }',
].join('\n')

const newLines = [
  "      // 走 banner 注入的真实 require —— 不经过本插件，拿到的才是真模块",
  "      // （import * as real 会被 esbuild 解析成垫片自身，形成自引用）",
  "      const lines = [`const real = require(${JSON.stringify(mod)})`, 'export default real']",
  '      for (const n of names) {',
  "        if (n === 'default') continue",
  '        lines.push(`export const ${n} = real.${n}`)',
  '      }',
].join('\n')

if (!s.includes(oldLines)) {
  console.error('OLD BLOCK 未命中 — 中止以免误改')
  process.exit(1)
}
s = s.replace(oldLines, newLines)
fs.writeFileSync(file, s)
console.log('[patch] builtin-shim 已改为真实 require 转发')
