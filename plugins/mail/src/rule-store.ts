/**
 * 邮件规则订阅的本地存储（Slice S-X）。
 *
 * 正本在本机 `ops.sqlite` 的两张表：`mail_rules`（规则）与 `mail_rule_hits`
 * （命中台账）。规则只描述「关键词 → 高优先级待办 + 先问我」，**不是**动作 DSL：
 * 巡检按关键词匹配最近 24 小时的邮件，命中只登记一条待确认记录并问 owner，
 * owner 回「确认 <hitId>」才建待办。
 *
 * 去重靠 `(rule_id, message_uid)` 唯一约束：同一封邮件重复巡检只问一次。
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'

const MIGRATION_MODULE = 'mail'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

/** 规则落地成待办时的优先级；`normal` 保留给以后的规则，当前一律 `high`。 */
export type MailRulePriority = 'normal' | 'high'

export interface StoredMailRule {
  id: string
  keyword: string
  priority: MailRulePriority
  /** 命中后是否先问 owner 再建待办（当前恒为 true）。 */
  confirm: boolean
  enabled: boolean
  createdAt: string
}

export type MailHitStatus = 'pending' | 'confirmed' | 'ignored'

export interface StoredMailHit {
  id: string
  ruleId: string
  /** IMAP uid 的字符串形式（`UNIQUE(rule_id, message_uid)` 的一部分）。 */
  messageUid: string
  subject: string
  from: string
  status: MailHitStatus
  createdAt: string
}

export interface MailRuleWrite {
  keyword: string
  priority: MailRulePriority
  confirm: boolean
}

export interface MailRuleHitWrite {
  ruleId: string
  uid: number | string
  subject: string
  from: string
}

export interface MailRuleStore {
  /** 同关键词已有启用规则时返回已有那条（并更新优先级/confirm），不重复建。 */
  createRule(input: MailRuleWrite): StoredMailRule
  listEnabledRules(): StoredMailRule[]
  /** 唯一约束去重：重复命中返回 `null`，调用方据此不再问第二遍。 */
  recordHit(input: MailRuleHitWrite): StoredMailHit | null
  listPendingHits(): StoredMailHit[]
  getHit(id: string): StoredMailHit | null
  /** 只允许 `pending` → `confirmed` / `ignored`；非 pending 返回 `null`。 */
  resolveHit(id: string, status: 'confirmed' | 'ignored'): StoredMailHit | null
  close(): void
}

interface RuleRow {
  id: string
  keyword: string
  priority: string
  confirm: number
  enabled: number
  created_at: string
}

interface HitRow {
  id: string
  rule_id: string
  message_uid: string
  subject: string
  from_addr: string
  status: string
  created_at: string
}

function toRule(row: RuleRow): StoredMailRule {
  return {
    id: row.id,
    keyword: row.keyword,
    priority: row.priority === 'normal' ? 'normal' : 'high',
    confirm: row.confirm !== 0,
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
  }
}

function toHit(row: HitRow): StoredMailHit {
  const status: MailHitStatus = row.status === 'confirmed'
    ? 'confirmed'
    : row.status === 'ignored' ? 'ignored' : 'pending'
  return {
    id: row.id,
    ruleId: row.rule_id,
    messageUid: row.message_uid,
    subject: row.subject,
    from: row.from_addr,
    status,
    createdAt: row.created_at,
  }
}

/** 默认库路径与宿主一致：`DSH_WFXM_DB` → `<DSH_WFXM_DATA_DIR>/ops.sqlite` → `/var/lib/dsh-wfxm/ops.sqlite`。 */
export function defaultMailDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DSH_WFXM_DB?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const dataDir = env.DSH_WFXM_DATA_DIR?.trim()
  return join(dataDir === undefined || dataDir === '' ? '/var/lib/dsh-wfxm' : dataDir, 'ops.sqlite')
}

function newRuleId(): string {
  return `mrl_${randomBytes(10).toString('hex')}`
}

function newHitId(): string {
  return `mrh_${randomBytes(10).toString('hex')}`
}

export function createMailRuleStore(dbPath: string = defaultMailDbPath()): MailRuleStore {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })

  const selectEnabled = db.prepare(
    'SELECT * FROM mail_rules WHERE enabled = 1 ORDER BY created_at ASC',
  )
  const selectRuleByKeyword = db.prepare(
    'SELECT * FROM mail_rules WHERE keyword = ? AND enabled = 1 ORDER BY created_at ASC',
  )
  const insertRule = db.prepare(`
    INSERT INTO mail_rules (id, keyword, priority, confirm, enabled, created_at)
    VALUES (@id, @keyword, @priority, @confirm, 1, @createdAt)
  `)
  const updateRule = db.prepare(
    'UPDATE mail_rules SET priority = @priority, confirm = @confirm WHERE id = @id',
  )
  // 只有 `(rule_id, message_uid)` 冲突被吞掉；其它约束错误照常抛。
  const insertHit = db.prepare(`
    INSERT INTO mail_rule_hits (id, rule_id, message_uid, subject, from_addr, status, created_at)
    VALUES (@id, @ruleId, @messageUid, @subject, @from, 'pending', @createdAt)
    ON CONFLICT (rule_id, message_uid) DO NOTHING
  `)
  const selectHit = db.prepare('SELECT * FROM mail_rule_hits WHERE id = ?')
  const selectPendingHits = db.prepare(
    "SELECT * FROM mail_rule_hits WHERE status = 'pending' ORDER BY created_at ASC",
  )
  const updateHitStatus = db.prepare(
    "UPDATE mail_rule_hits SET status = ? WHERE id = ? AND status = 'pending'",
  )

  const selectRule = db.prepare('SELECT * FROM mail_rules WHERE id = ?')
  function ruleOf(id: string): StoredMailRule | null {
    const row = selectRule.get(id) as RuleRow | undefined
    return row === undefined ? null : toRule(row)
  }

  function hitOf(id: string): StoredMailHit | null {
    const row = selectHit.get(id) as HitRow | undefined
    return row === undefined ? null : toHit(row)
  }

  return {
    createRule(input) {
      const at = new Date().toISOString()
      const existing = selectRuleByKeyword.get(input.keyword) as RuleRow | undefined
      if (existing !== undefined) {
        // 同关键词再来一次就是改规则，不新增第二行（否则同一封邮件会被问两遍）。
        updateRule.run({
          id: existing.id,
          priority: input.priority,
          confirm: input.confirm ? 1 : 0,
        })
        const updated = ruleOf(existing.id)
        if (updated === null) throw new Error(`mail rule ${existing.id} vanished after update`)
        return updated
      }
      const id = newRuleId()
      insertRule.run({
        id,
        keyword: input.keyword,
        priority: input.priority,
        confirm: input.confirm ? 1 : 0,
        createdAt: at,
      })
      const created = ruleOf(id)
      if (created === null) throw new Error(`mail rule ${id} vanished after insert`)
      return created
    },

    listEnabledRules() {
      return (selectEnabled.all() as RuleRow[]).map(toRule)
    },

    recordHit(input) {
      const id = newHitId()
      const info = insertHit.run({
        id,
        ruleId: input.ruleId,
        messageUid: String(input.uid),
        subject: input.subject,
        from: input.from,
        createdAt: new Date().toISOString(),
      })
      if (info.changes === 0) return null
      return hitOf(id)
    },

    listPendingHits() {
      return (selectPendingHits.all() as HitRow[]).map(toHit)
    },

    getHit(id) {
      return hitOf(id)
    },

    resolveHit(id, status) {
      const info = updateHitStatus.run(status, id)
      if (info.changes === 0) return null
      return hitOf(id)
    },

    close() {
      db.close()
    },
  }
}
