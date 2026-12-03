// 把 @opencode/sdk 整树打包为单文件 ESM（opencode-dist/sdk.mjs）
//
// 为什么不直接动态 import SDK：
// 1. SDK 是 ESM-only，Electron 主进程（CJS + asar）动态 import asar 内 ESM 有已知缺陷
// 2. SDK 产线用了较新 V8 语法 + Node 24 的 API（node:sqlite.backup / node:module.registerHooks 等），
//    Electron 35（Chromium 134 / Node 22）解析与提供能力都不够
// esbuild 打包成单文件 + 语法降级（target node20）+ 内置兼容垫片，一起解决；
// 产物放 opencode-dist（已配置 asarUnpack），宿主从真实文件系统绝对路径加载
//
// 原生/不可用模块用 stub 插件顶替（宿主用不到对应功能，用到时也会得到可理解的错误）

const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')

const entry = path.join(__dirname, '..', 'node_modules', '@opencode', 'sdk', 'dist', 'index.js')
const outfile = path.join(__dirname, '..', 'opencode-dist', 'sdk.mjs')

// 这些包在打包产物中以 stub 形式存在：
// - @parcel/watcher：文件监视（N-API 原生），嵌入宿主不使用
// - ffi-rs / @lydell/node-pty：原生 FFI/PTY，宿主不提供终端能力（v1.7 起终端已下线）
// - @anthropic-ai/claude-agent-sdk：可选依赖，npm 树里不存在
const STUBBED = [
  '@parcel/watcher',
  'ffi-rs',
  '@lydell/node-pty',
  '@anthropic-ai/claude-agent-sdk',
]

// 这些 Node 内置模块在 Electron 35 的 Node 22 里缺少 SDK 用到的导出，
// 统一垫片：有真实导出就转发，没有的用抛错兜底（对应功能不可用但不崩）
const SHIMMED_NODE_MODULES = ['node:sqlite', 'node:module']

const IMPORT_RE = /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g
const SCAN_EXT = /\.(js|mjs|cjs)$/
const SCAN_ROOTS = [
  'node_modules/@opencode',
  'node_modules/@ff-labs',
  'node_modules/@lydell',
  'node_modules/@effect',
]

// 扫描源码里对指定模块的具名导入（供 stub / 垫片生成对应 export）
function collectNamedImports(specFilter, exts) {
  const names = new Set()
  const walk = (d) => {
    let entries
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const f of entries) {
      const p = path.join(d, f.name)
      if (f.isDirectory()) walk(p)
      else if (exts.test(f.name)) {
        let src
        try { src = fs.readFileSync(p, 'utf8') } catch { continue }
        for (const m of src.matchAll(IMPORT_RE)) {
          const spec = m[2]
          if (!specFilter(spec)) continue
          for (let n of m[1].split(',')) {
            n = n.trim().split(' as ')[0].trim()
            if (n && /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(n)) names.add(n)
          }
        }
      }
    }
  }
  for (const root of SCAN_ROOTS) {
    const absRoot = path.join(__dirname, '..', root)
    if (fs.existsSync(absRoot)) walk(absRoot)
  }
  return [...names]
}

const stubPlugin = {
  name: 'native-stubs',
  setup(build) {
    const namesByPkg = {}
    for (const pkg of STUBBED) {
      namesByPkg[pkg] = collectNamedImports(
        (spec) => spec === pkg || spec.startsWith(pkg + '/'),
        SCAN_EXT,
      )
    }
    const summary = Object.fromEntries(Object.entries(namesByPkg).map(([k, v]) => [k, [...v]]))
    if (Object.keys(summary).length) {
      console.log('[build-sdk-bundle] stub 具名导出:', JSON.stringify(summary))
    }

    const pattern = new RegExp(
      '^(' + STUBBED.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(/.*)?$',
    )
    build.onResolve({ filter: pattern }, (args) => ({ path: args.path, namespace: 'native-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'native-stub' }, (args) => {
      const pkgKey = STUBBED.find((s) => args.path === s || args.path.startsWith(s + '/'))
      const names = [...(namesByPkg[pkgKey ?? ''] ?? [])]
      const lines = [`// stub: ${args.path}（原生模块，嵌入宿主不提供）`, 'export default {}']
      if (names.length) lines.push(`export let ${names.join(', ')}`)
      return { contents: lines.join('\n') + '\n', loader: 'js' }
    })
  },
}

const builtinShimPlugin = {
  name: 'node-builtin-shim',
  setup(build) {
    const filter = new RegExp(
      '^(' + SHIMMED_NODE_MODULES.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$',
    )
    build.onResolve({ filter }, (args) => ({ path: args.path, namespace: 'builtin-shim' }))
    build.onLoad({ filter: /.*/, namespace: 'builtin-shim' }, (args) => {
      const mod = args.path
      const names = collectNamedImports((spec) => spec === mod, SCAN_EXT)
      // 走 banner 注入的真实 require —— 不经过本插件，拿到的才是真模块
      // （import * as real 会被 esbuild 解析成垫片自身，形成自引用）
      const lines = [`const real = require(${JSON.stringify(mod)})`, 'export default real']
      for (const n of names) {
        if (n === 'default') continue
        lines.push(`export const ${n} = real.${n}`)
      }
      console.log(
        `[build-sdk-bundle] 垫片 ${mod}: 扫描到 ${names.length} 个具名导入，全部经 real.* 转发（缺失导出运行时抛错）`,
      )
      return { contents: lines.join('\n') + '\n', loader: 'js' }
    })
  },
}

esbuild
  .build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile,
    minify: false,
    sourcemap: false,
    banner: { js: "import { createRequire as __mimoCreateRequire } from 'module'; const require = __mimoCreateRequire(import.meta.url);" },
    logLevel: 'warning',
    alias: { 'jsonc-parser': path.join(__dirname, '..', 'node_modules', 'jsonc-parser', 'lib', 'esm', 'main.js') },
    plugins: [stubPlugin],
  })
  .then((r) => {
    if (r.errors?.length) {
      console.error('[build-sdk-bundle] 打包有错误')
      process.exit(1)
    }
    // photon wasm：宿主经 OPENCODE_PHOTON_WASM_PATH 定位，asarUnpack 后必须是真实文件
    // （CI 干净检出没有 opencode-dist，必须在这里从依赖树拷入）
    const wasmSrc = path.join(__dirname, '..', 'node_modules', '@silvia-odwyer', 'photon-node', 'photon_rs_bg.wasm')
    const wasmDst = path.join(path.dirname(outfile), 'photon_rs_bg.wasm')
    if (fs.existsSync(wasmSrc)) {
      fs.copyFileSync(wasmSrc, wasmDst)
      console.log('[build-sdk-bundle] 已拷贝 photon wasm →', wasmDst)
    } else {
      console.error('[build-sdk-bundle] 找不到 photon wasm（@silvia-odwyer/photon-node）——宿主将无法加载')
      process.exit(1)
    }
    console.log('[build-sdk-bundle] 已生成', outfile)
  })
  .catch((e) => {
    console.error('[build-sdk-bundle] 失败:', e.message)
    process.exit(1)
  })
