/**
 * 生活项目与食材清单的本地存储（S-T）。
 *
 * 正本在服务器：单库 `ops.sqlite` 的 `home_projects` / `home_project_steps` / `pantry_items`。
 * 生活项目**不进任务内核**（任务 worker 会在仓库里执行），这里只是「项目 + 步骤清单」；
 * 食材清单也不接购物平台、不自动下单。
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'

const MIGRATION_MODULE = 'home'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

export interface StoredProject {
  projectId: string
  name: string
  createdAt: string
}

export interface StoredStep {
  /** 从 0 递增，按创建时的顺序。 */
  position: number
  text: string
  done: boolean
}

export interface ProjectWrite {
  name: string
  steps: string[]
}

export interface StoredPantryItem {
  itemId: string
  name: string
  quantity: number
  unit: string
  /** `YYYY-MM-DD`；`null` 表示没记到期日。 */
  expiresOn: string | null
  createdAt: string
  updatedAt: string
}

export interface PantryItemWrite {
  name: string
  quantity: number
  unit: string
  expiresOn?: string
}

/** 取用后的结果：`item` 是**取用后**的状态，减到 0 时该行被删除（`item.quantity` 为 0）。 */
export interface PantryConsumeResult {
  item: StoredPantryItem
  removed: boolean
}

export interface HomeStore {
  createProject(input: ProjectWrite): StoredProject
  listProjects(): Array<StoredProject & { steps: StoredStep[] }>
  addPantryItem(input: PantryItemWrite): StoredPantryItem
  listPantryItems(): StoredPantryItem[]
  /** 按名称（大小写不敏感）取第一项；同名多条由 query 层先查重，这里不猜。 */
  consumePantryItem(input: { name: string; quantity: number }): PantryConsumeResult | null
  close(): void
}

interface ProjectRow {
  id: string
  name: string
  created_at: string
}

interface StepRow {
  project_id: string
  position: number
  text: string
  done: number
}

interface PantryRow {
  id: string
  name: string
  quantity: number
  unit: string
  expires_on: string | null
  created_at: string
  updated_at: string
}

function toProject(row: ProjectRow): StoredProject {
  return { projectId: row.id, name: row.name, createdAt: row.created_at }
}

function toStep(row: StepRow): StoredStep {
  return { position: row.position, text: row.text, done: row.done !== 0 }
}

function toPantryItem(row: PantryRow): StoredPantryItem {
  return {
    itemId: row.id,
    name: row.name,
    quantity: row.quantity,
    unit: row.unit,
    expiresOn: row.expires_on,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** 默认库路径与宿主一致：`DSH_WFXM_DB` → `<DSH_WFXM_DATA_DIR>/ops.sqlite`。 */
export function defaultHomeDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DSH_WFXM_DB?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const dataDir = env.DSH_WFXM_DATA_DIR?.trim()
  return join(dataDir === undefined || dataDir === '' ? '/var/lib/dsh-wfxm' : dataDir, 'ops.sqlite')
}

function migrate(db: Database): void {
  runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })
}

function newProjectId(): string {
  return `prj_${randomBytes(10).toString('hex')}`
}

function newPantryItemId(): string {
  return `pan_${randomBytes(10).toString('hex')}`
}

/** 浮点减法会留尾数（0.6 - 0.2），统一收敛到 3 位小数。 */
function roundQuantity(value: number): number {
  return Math.round(value * 1000) / 1000
}

export function createHomeStore(dbPath: string = defaultHomeDbPath()): HomeStore {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  migrate(db)

  const insertProject = db.prepare(
    'INSERT INTO home_projects (id, name, created_at) VALUES (?, ?, ?)',
  )
  const insertStep = db.prepare(
    'INSERT INTO home_project_steps (project_id, position, text, done) VALUES (?, ?, ?, 0)',
  )
  const selectProjects = db.prepare('SELECT * FROM home_projects ORDER BY created_at ASC, id ASC')
  const selectSteps = db.prepare(
    'SELECT * FROM home_project_steps WHERE project_id = ? ORDER BY position ASC',
  )
  const insertPantryItem = db.prepare(`
    INSERT INTO pantry_items (id, name, quantity, unit, expires_on, created_at, updated_at)
    VALUES (@id, @name, @quantity, @unit, @expiresOn, @createdAt, @updatedAt)
  `)
  const selectPantryItems = db.prepare(`
    SELECT * FROM pantry_items
    ORDER BY (expires_on IS NULL), expires_on ASC, created_at ASC
  `)
  const selectPantryByName = db.prepare(`
    SELECT * FROM pantry_items WHERE lower(name) = lower(?)
    ORDER BY created_at ASC, id ASC
  `)
  const updatePantryQuantity = db.prepare(
    'UPDATE pantry_items SET quantity = @quantity, updated_at = @updatedAt WHERE id = @id',
  )
  const deletePantryItem = db.prepare('DELETE FROM pantry_items WHERE id = ?')

  // 项目与步骤必须同时落库：半写会让「项目存在但没有步骤」变成静默错误。
  const writeProject = db.transaction((project: StoredProject, steps: string[]): void => {
    insertProject.run(project.projectId, project.name, project.createdAt)
    steps.forEach((text, position) => {
      insertStep.run(project.projectId, position, text)
    })
  })

  return {
    createProject(input) {
      const project: StoredProject = {
        projectId: newProjectId(),
        name: input.name,
        createdAt: new Date().toISOString(),
      }
      writeProject(project, input.steps)
      return project
    },

    listProjects() {
      return (selectProjects.all() as ProjectRow[]).map((row) => ({
        ...toProject(row),
        steps: (selectSteps.all(row.id) as StepRow[]).map(toStep),
      }))
    },

    addPantryItem(input) {
      const at = new Date().toISOString()
      const item: StoredPantryItem = {
        itemId: newPantryItemId(),
        name: input.name,
        quantity: input.quantity,
        unit: input.unit,
        expiresOn: input.expiresOn ?? null,
        createdAt: at,
        updatedAt: at,
      }
      insertPantryItem.run({
        id: item.itemId,
        name: item.name,
        quantity: item.quantity,
        unit: item.unit,
        expiresOn: item.expiresOn,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })
      return item
    },

    listPantryItems() {
      return (selectPantryItems.all() as PantryRow[]).map(toPantryItem)
    },

    consumePantryItem(input) {
      const row = selectPantryByName.get(input.name) as PantryRow | undefined
      if (row === undefined) return null
      const current = toPantryItem(row)
      const remaining = roundQuantity(current.quantity - input.quantity)
      const updatedAt = new Date().toISOString()
      if (remaining <= 0) {
        deletePantryItem.run(current.itemId)
        return { item: { ...current, quantity: 0, updatedAt }, removed: true }
      }
      updatePantryQuantity.run({ id: current.itemId, quantity: remaining, updatedAt })
      return { item: { ...current, quantity: remaining, updatedAt }, removed: false }
    },

    close() {
      db.close()
    },
  }
}
