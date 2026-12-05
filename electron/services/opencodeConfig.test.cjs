// opencodeConfig 单测：只操作临时文件，绝不碰用户真实的 ~/.config/opencode/opencode.jsonc
const fs = require('fs')
const os = require('os')
const path = require('path')
const { parse } = require('jsonc-parser')
// describe / it / expect 等由 vite.config.ts 的 test.globals 注入（vitest 不允许 CJS require 自身）
const cfg = require('./opencodeConfig.cjs')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xiake-ocfg-'))
let cfgPath = ''

// 模拟用户自己维护的配置：有注释、有手写 provider、有与 provider 无关的键
const USER_FILE = [
  '{',
  '  // 顶层注释：默认模型',
  '  "model": "openai/gpt-4o",',
  '  "provider": {',
  '    // OpenAI 是我手写的',
  '    "openai": {',
  '      "npm": "@ai-sdk/openai", // 不许动',
  '      "options": { "baseURL": "https://my-proxy.example/v1" },',
  '      "models": {',
  '        "gpt-4o": { "name": "GPT-4o", "limit": { "context": 128000, "output": 16384 } }',
  '      }',
  '    },',
  '    // 这是给 opencode CLI 用的，与暇客无关',
  '    "my-proxy": {',
  '      "npm": "@ai-sdk/openai-compatible",',
  '      "options": { "apiKey": "user-own-key" }',
  '    }',
  '  },',
  '  "mcp": {',
  '    "websearch": { "type": "remote", "url": "https://mcp.example.com/mcp" }',
  '  }',
  '}',
  '',
].join('\n')

const USER_COMMENTS = ['顶层注释：默认模型', 'OpenAI 是我手写的', '不许动', '这是给 opencode CLI 用的，与暇客无关']

function write(text) {
  fs.writeFileSync(cfgPath, text, 'utf-8')
}
function read() {
  return fs.readFileSync(cfgPath, 'utf-8')
}
// 读回并断言是合法 JSONC，返回解析结果
function data(text) {
  const errors = []
  const d = parse(text === undefined ? read() : text, errors, { allowTrailingComma: true })
  expect(errors).toHaveLength(0)
  return d
}
function sync(keys, params, modelsByProvider, store) {
  return cfg.syncProviderConfig(keys, params, modelsByProvider, cfgPath, store || cfg.memoryStore())
}

beforeEach(() => {
  cfgPath = path.join(tmpRoot, 'opencode-' + Math.random().toString(36).slice(2) + '.jsonc')
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe('凭据同步', () => {
  it('文件不存在：创建自持式 provider 定义，baseURL 按内置表兜底', () => {
    expect(fs.existsSync(cfgPath)).toBe(false)
    const r = sync({ deepseek: 'sk-1' })
    expect(r).toEqual({ ok: true, changed: true })
    expect(data().provider.deepseek).toEqual({
      npm: '@ai-sdk/openai-compatible',
      name: 'deepseek',
      options: { baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-1' },
      models: {},
    })
  })

  it('只改 apiKey：全文注释与其余键原样保留', () => {
    write(USER_FILE)
    const r = sync({ openai: 'sk-new' })
    expect(r).toEqual({ ok: true, changed: true })
    const text = read()
    for (const c of USER_COMMENTS) expect(text).toContain(c)
    const d = data(text)
    // 已有定义只合并 apiKey：npm / baseURL / models 都是用户写的，不覆盖
    expect(d.provider.openai).toEqual({
      npm: '@ai-sdk/openai',
      options: { baseURL: 'https://my-proxy.example/v1', apiKey: 'sk-new' },
      models: { 'gpt-4o': { name: 'GPT-4o', limit: { context: 128000, output: 16384 } } },
    })
    // 与本次同步无关的 provider 和键一个字节都不动
    expect(d.provider['my-proxy'].options.apiKey).toBe('user-own-key')
    expect(d.model).toBe('openai/gpt-4o')
    expect(d.mcp.websearch.url).toBe('https://mcp.example.com/mcp')
    expect(text).toContain('"my-proxy": {')
  })

  it('最小改动：一次 apiKey 变化只产出一个改动点', () => {
    write(USER_FILE)
    sync({ openai: 'sk-new' })
    const before = data()
    const after = cfg.planConfig(before, { openai: 'sk-other' }, null, null, cfg.memoryStore())
    const changes = []
    cfg.collectChanges([], before, after, changes)
    expect(changes.map((c) => c[0])).toEqual([['provider', 'openai', 'options', 'apiKey']])
  })

  it('无实际变化不写盘（幂等）', () => {
    const store = cfg.memoryStore()
    sync({ openai: 'sk-1' }, null, null, store)
    const first = read()
    const stat = fs.statSync(cfgPath)
    const r = sync({ openai: 'sk-1' }, null, null, store)
    expect(r).toEqual({ ok: true, changed: false })
    expect(read()).toBe(first)
    expect(fs.statSync(cfgPath).mtimeMs).toBe(stat.mtimeMs)
  })

  it('Key 移除后只清理自己记过账的 provider', () => {
    const store = cfg.memoryStore()
    write(USER_FILE)
    sync({ openai: 'sk-1', 'my-proxy': 'sk-2' }, null, null, store)
    // 用户在设置页删掉了 openai 的 Key：摘掉 openai 的 apiKey，仍在名单里的 my-proxy 不动
    const r = sync({ 'my-proxy': 'sk-2' }, null, null, store)
    expect(r).toEqual({ ok: true, changed: true })
    const d = data()
    expect(d.provider.openai.options).toEqual({ baseURL: 'https://my-proxy.example/v1' })
    expect(d.provider['my-proxy'].options.apiKey).toBe('sk-2')
  })

  it('记账清理覆盖顶层 apiKey 与 options.apiKey 两种写法', () => {
    const store = cfg.memoryStore()
    write(
      '{\n  "provider": {\n    "old": { "apiKey": "sk-old", "options": { "baseURL": "https://old.example/v1" } }\n  }\n}\n',
    )
    sync({ old: 'sk-1' }, null, null, store)
    sync({}, null, null, store)
    expect(data().provider.old).toEqual({ options: { baseURL: 'https://old.example/v1' } })
  })

  it('空白 Key 跳过，不创建 provider', () => {
    const r = sync({ deepseek: '   ' })
    expect(r).toEqual({ ok: true, changed: false })
    expect(fs.existsSync(cfgPath)).toBe(false)
  })

  it('provider 不是对象：有内容才整体替换，其余键保留', () => {
    write('{\n  // 别丢\n  "model": "x",\n  "provider": null\n}\n')
    expect(sync({ deepseek: '   ' })).toEqual({ ok: true, changed: false })
    expect(sync({ deepseek: 'sk-1' })).toEqual({ ok: true, changed: true })
    const text = read()
    expect(text).toContain('别丢')
    const d = data(text)
    expect(d.model).toBe('x')
    expect(Object.keys(d.provider)).toEqual(['deepseek'])
    expect(d.provider.deepseek.options.apiKey).toBe('sk-1')
  })

  it('非法 JSONC：放弃写入并返回错误，文件原样', () => {
    write('{ "provider": { "a": 1, } } }')
    const r = sync({ openai: 'sk-1' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('不是合法 JSONC')
    expect(read()).toBe('{ "provider": { "a": 1, } } }')
  })

  it('根节点不是对象：放弃写入', () => {
    write('[1, 2]')
    const r = sync({ openai: 'sk-1' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('根节点')
    expect(read()).toBe('[1, 2]')
  })

  it('空文件按 {} 起步', () => {
    write('')
    const r = sync({ deepseek: 'sk-1' })
    expect(r).toEqual({ ok: true, changed: true })
    expect(data().provider.deepseek.options.apiKey).toBe('sk-1')
  })

  it('CRLF 文件保持 CRLF', () => {
    write(USER_FILE.replace(/\n/g, '\r\n'))
    sync({ openai: 'sk-1' })
    expect(read()).not.toMatch(/(^|[^\r])\n/)
    expect(data().provider.openai.options.apiKey).toBe('sk-1')
  })
})

describe('模型参数', () => {
  it('baseURL 写入后再清空则摘除', () => {
    write(USER_FILE)
    sync(null, { openai: { baseURL: 'https://new.example/v1' } })
    expect(data().provider.openai.options.baseURL).toBe('https://new.example/v1')
    sync(null, { openai: { baseURL: '' } })
    expect(data().provider.openai.options).toEqual({})
  })

  it('采样参数写入与摘除；limit 成对才写，缺一不写', () => {
    write(USER_FILE)
    const params = {
      openai: { temperature: 0.5, maxTokens: 4096, topP: 0.9, limit: { context: 200000, output: 8192 } },
    }
    sync(null, params, { openai: ['gpt-4o'] })
    expect(data().provider.openai.models['gpt-4o']).toEqual({
      name: 'GPT-4o',
      limit: { context: 200000, output: 8192 },
      options: { temperature: 0.5, maxTokens: 4096, topP: 0.9 },
    })
    // 清空采样参数 → options 清空；limit 不成对 → 摘除
    sync(null, { openai: { limit: { context: 1000 } } }, { openai: ['gpt-4o'] })
    expect(data().provider.openai.models['gpt-4o']).toEqual({ name: 'GPT-4o', options: {} })
  })

  it('自定义模型：新增写 name，删除时只摘掉自己记过的条目', () => {
    const store = cfg.memoryStore()
    write(USER_FILE)
    sync(null, { openai: { customModels: [{ id: 'my-model', name: 'My Model' }] } }, null, store)
    expect(data().provider.openai.models['my-model']).toEqual({ name: 'My Model' })
    sync(null, { openai: { customModels: [] } }, null, store)
    const d = data()
    expect(d.provider.openai.models['my-model']).toBeUndefined()
    expect(d.provider.openai.models['gpt-4o'].name).toBe('GPT-4o')
    expect(store.state.custom.openai).toEqual([])
  })

  it('参数面板没涉及到的 provider 与注释不动', () => {
    write(USER_FILE)
    sync(null, { openai: { temperature: 0.3 } }, { openai: ['gpt-4o'] })
    const text = read()
    for (const c of USER_COMMENTS) expect(text).toContain(c)
    expect(data(text).provider['my-proxy']).toEqual({
      npm: '@ai-sdk/openai-compatible',
      options: { apiKey: 'user-own-key' },
    })
  })

  it('新 provider 的参数：建出完整骨架，baseURL 不兜底', () => {
    sync({ volc: 'sk-1' }, { volc: { baseURL: 'https://ark.example/api/v3', temperature: 0.2 } }, { volc: ['doubao'] })
    expect(data().provider.volc).toEqual({
      npm: '@ai-sdk/openai-compatible',
      name: 'volc',
      options: { baseURL: 'https://ark.example/api/v3', apiKey: 'sk-1' },
      models: { doubao: { options: { temperature: 0.2 } } },
    })
  })
})
