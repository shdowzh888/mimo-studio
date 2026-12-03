// MiMo Code Desktop — Electron Main Process
// 数据库服务：SQLite 初始化 + 受控 schema 迁移
//
// 驱动说明：原来用 better-sqlite3（原生模块）。v13 起不再发布 Electron 预编译，
// 而 Electron 45 内置的 node:sqlite（Node 24）能力已完全覆盖本应用的使用面
// （exec / prepare.get/all/run / PRAGMA / 事务），故迁移到内置驱动：
// - 不再有原生模块 → 构建无需预编译/编译器，CI 与本地一致
// - 数据文件格式不变，老库直接打开
// 兼容层：better-sqlite3 的 db.pragma(source, {simple}) 与 db.transaction(fn)
// 两个惯用法在 initDatabase 里以同签名补回，消费方（secret.cjs 等）无需改动。

const { DatabaseSync } = require('node:sqlite')
const path = require('path')
const os = require('os')
const fs = require('fs')

let db

function getDbPath() {
  return path.join(getMimoDataDir(), 'mimo-code.db')
}

function getMimoDataDir() {
  return path.join(os.homedir(), '.mimocode')
}

// better-sqlite3 兼容层：
// - db.pragma(source, { simple })  → PRAGMA 语句，simple 时取标量
// - db.transaction(fn)             → BEGIN/COMMIT/ROLLBACK 包装（保持原签名可传参）
function attachCompat(db) {
  db.pragma = (source, opts) => {
    const row = db.prepare(`PRAGMA ${source}`).get()
    if (opts?.simple) {
      const v = row ? Object.values(row)[0] : undefined
      return v
    }
    return row
  }
  db.transaction = (fn) => (...args) => {
    db.exec('BEGIN')
    try {
      const result = fn(...args)
      db.exec('COMMIT')
      return result
    } catch (e) {
      try { db.exec('ROLLBACK') } catch {}
      throw e
    }
  }
}

// ────────────────────────────────────────────────────────────
// Migration registry
// 索引 = PRAGMA user_version 目标值；每个函数把库从 i 升到 i+1
// 只追加，不修改：发布过的 migration 不允许再改
// ────────────────────────────────────────────────────────────
const MIGRATIONS = [
  // 0 -> 1: 初始 schema
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'mimo-free',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        system_prompt TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        model TEXT,
        provider TEXT,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        provider TEXT PRIMARY KEY,
        key TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        api_key TEXT,
        bootstrap_url TEXT,
        enabled INTEGER DEFAULT 1,
        config TEXT
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        command TEXT,
        args TEXT,
        url TEXT,
        env TEXT,
        enabled INTEGER DEFAULT 1,
        status TEXT DEFAULT 'stopped'
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)

    // 预置 MiMo Free provider
    db.prepare(`
      INSERT OR IGNORE INTO providers (id, name, type, endpoint, auth_type, bootstrap_url, enabled)
      VALUES ('mimo-free', 'MiMo Auto', 'mimo-free',
              'https://api.xiaomimimo.com/api/free-ai/openai',
              'jwt-bootstrap', 'https://api.xiaomimimo.com/api/free-ai/bootstrap', 1)
    `).run()

    // 预置默认设置
    db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultModel', 'mimo-auto')`).run()
    db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('defaultProvider', 'mimo-free')`).run()
    db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('first-launch', 'true')`).run()
  },
  // 1 -> 2: 添加索引加速消息查询
  (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_messages_conv_timestamp ON messages(conversation_id, timestamp);
    `)
  },
  // 2 -> 3: 清理废弃表
  // （v1.5 当时）聊天数据在 mimo serve 侧，设置走 settings 表，API key 走 secret.cjs 的加密键。
  // 以下五张表是旧直连时代遗留，全代码无任何读写（已核实），DROP 掉减少困惑。
  // 注意：fresh install 仍会先建表（migration 0/1）再在此 DROP —— append-only 规则下
  // 不改已发布 migration，这点一次性浪费可接受。
  (db) => {
    db.exec(`
      DROP INDEX IF EXISTS idx_messages_conv_timestamp;
      DROP INDEX IF EXISTS idx_messages_conversation_id;
      DROP TABLE IF EXISTS messages;
      DROP TABLE IF EXISTS conversations;
      DROP TABLE IF EXISTS api_keys;
      DROP TABLE IF EXISTS mcp_servers;
      DROP TABLE IF EXISTS providers;
    `)
    console.log('[db] Dropped legacy tables: messages, conversations, api_keys, mcp_servers, providers')
  },
  // 3 -> 4: 清理孤儿设置键
  // MCP 视图已改为读写 ~/.config/opencode/opencode.jsonc 的 mcp 字段（见 services/mcpConfig.cjs），
  // settings 表里的 mcpServers 键不再有任何读写方，属残留数据。
  (db) => {
    const r = db.prepare(`DELETE FROM settings WHERE key = 'mcpServers'`).run()
    const n = r && typeof r.changes === 'number' ? r.changes : 0
    if (n > 0) console.log(`[db] Removed orphan settings key: mcpServers (${n} row)`)
  },
  // 后续 migration 在此 push：
  //   (db) => { db.exec('ALTER TABLE ... ADD COLUMN ...') }
]

function runMigrations(db) {
  const current = db.pragma('user_version', { simple: true })
  if (current >= MIGRATIONS.length) return

  console.log(`[db] Migrating schema: v${current} -> v${MIGRATIONS.length}`)
  // 在事务中跑所有 pending migration，失败则整体回滚
  const runAll = db.transaction(() => {
    for (let v = current; v < MIGRATIONS.length; v++) {
      MIGRATIONS[v](db)
      db.exec(`PRAGMA user_version = ${v + 1}`)
      console.log(`[db]   migrated to v${v + 1}`)
    }
  })
  runAll()
}

function initDatabase() {
  const dir = getMimoDataDir()
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const dbPath = getDbPath()
  db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  attachCompat(db)

  runMigrations(db)
  return db
}

function getDb() {
  return db
}

function closeDatabase() {
  if (db) {
    db.close()
    db = null
  }
}

module.exports = { initDatabase, getDb, closeDatabase, getMimoDataDir }
