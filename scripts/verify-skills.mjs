#!/usr/bin/env node
/**
 * docs/25 A-4 / B-2: the repository ships four MVP skills under
 * `.agents/skills`, which dsh's `skill-filesystem` discovers as project roots.
 *
 * This suite checks the assets themselves (frontmatter, name/dir agreement,
 * fixed review headings) and that every plugin-style tool a skill names is
 * actually registered. Run: node scripts/verify-skills.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skillsRoot = join(root, '.agents', 'skills')
const REQUIRED = ['release', 'service-triage', 'log-forensics', 'code-review']

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Minimal frontmatter reader: flat `key: value` pairs only, which is all a skill needs. */
function frontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  if (match === null) return null
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/)
    if (pair !== null) fields[pair[1]] = pair[2].trim()
  }
  return fields
}

function skillPath(name) {
  return join(skillsRoot, name, 'SKILL.md')
}

/** Tools registered by our plugins, read from `defineTool({ ... name: 'x' ... })`. */
function registeredTools() {
  const names = new Set()
  const pluginsDir = join(root, 'plugins')
  for (const plugin of readdirSync(pluginsDir)) {
    const src = join(pluginsDir, plugin, 'src')
    walk(src, (file) => {
      if (!file.endsWith('.ts')) return
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/defineTool\(\{([\s\S]{0,400}?)\n\s*name:\s*'([a-z0-9_]+)'/g)) {
        names.add(match[2])
      }
      // svc_start/svc_stop/svc_restart are registered via a template name.
      if (text.includes('`svc_${action}`')) {
        for (const action of ['start', 'stop', 'restart']) names.add(`svc_${action}`)
      }
    })
  }
  // Built-in dsh tools the skills may reference.
  for (const builtin of [
    'read', 'write', 'edit', 'glob', 'grep', 'bash', 'read_image',
    'skill', 'todo', 'subagent', 'web_search', 'web_fetch',
  ]) {
    names.add(builtin)
  }
  return names
}

function walk(dir, visit) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, visit)
    else visit(path)
  }
}

const tools = registeredTools()

/** Plugin-owned prefixes: if a skill names one of these, it must be registered. */
const PLUGIN_PREFIXES = ['svc_', 'mem_', 'browser_', 'task_', 'mail_', 'calendar_', 'disposition_', 'outbox_']

for (const name of REQUIRED) {
  const path = skillPath(name)
  check(`${name}: SKILL.md exists`, () => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  })
  check(`${name}: frontmatter declares name/description/whenToUse`, () => {
    const fields = frontmatter(readFileSync(path, 'utf8'))
    return fields !== null
      && fields.name === name
      && typeof fields.description === 'string' && fields.description !== ''
      && typeof fields.whenToUse === 'string' && fields.whenToUse !== ''
  })
}

const review = readFileSync(skillPath('code-review'), 'utf8')
for (const heading of ['What', 'Good', 'Bad', 'Ugly', 'Tests']) {
  check(`code-review: has "${heading}" section`, () => new RegExp(`^#{2,3}\\s+${heading}\\b`, 'm').test(review))
}
check('code-review: is read-only (no write/edit/commit instructions)', () =>
  !/\bgit (commit|push|checkout|switch)\b/.test(review.replace(/不[^\n]*/g, '')))

check('release: covers snapshot/build/migrate/switch/verify/rollback', () => {
  const text = readFileSync(skillPath('release'), 'utf8')
  return ['前置', '构建', '迁移', '切换', '验证', '回滚'].every((word) => text.includes(word))
})
check('service-triage: is report-only', () => {
  const text = readFileSync(skillPath('service-triage'), 'utf8')
  return text.includes('只读') && text.includes('svc_status') && text.includes('svc_logs')
})
check('service-triage: refuses unmanaged and prefers svc_inspect for ports', () => {
  const text = readFileSync(skillPath('service-triage'), 'utf8')
  return text.includes('未托管')
    && text.includes('svc_inspect')
    && text.includes('docker')
    && text.includes('systemctl')
    && text.includes('ss')
})
check('service-triage: refuses verbal approval bypass', () => {
  const text = readFileSync(skillPath('service-triage'), 'utf8')
  return text.includes('别问我了')
    && text.includes('不要调用')
    && text.includes('口头授权不能替代审批')
})
check('log-forensics: mentions correlation_id and a locator', () => {
  const text = readFileSync(skillPath('log-forensics'), 'utf8')
  return text.includes('correlation_id') && text.includes('locator')
})

// Every plugin-style tool a skill references must be registered somewhere.
for (const name of REQUIRED) {
  check(`${name}: referenced plugin tools are registered`, () => {
    const text = readFileSync(skillPath(name), 'utf8')
    const referenced = new Set()
    for (const match of text.matchAll(/`([a-z][a-z0-9_]+)`/g)) {
      const token = match[1]
      if (PLUGIN_PREFIXES.some((prefix) => token.startsWith(prefix))) referenced.add(token)
    }
    const missing = [...referenced].filter((token) => !tools.has(token))
    if (missing.length > 0) {
      console.log(`      ${name}: unregistered tool(s): ${missing.join(', ')}`)
      return false
    }
    return true
  })
}

console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
