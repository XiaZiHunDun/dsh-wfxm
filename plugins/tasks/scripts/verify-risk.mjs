/**
 * Risk escalation policy (tasks/risk.ts): the model never raises risk, this
 * deterministic layer may, and only when it can attach a template assertion.
 */

import assert from 'node:assert/strict'

const { isCalendarWriteIntent, isImSendIntent, isMailArchiveIntent, isMailDraftIntent, isMailSendIntent, managedUnitFor, planTaskRisk, planTaskRiskForTexts } = await import('../lib/index.js')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass++
      console.log(`PASS  ${name}`)
    } else {
      fail++
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail++
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

check('「重启 demo 服务」升到 R3，并带 unit_restarted + service_active 两条模板断言', () => {
  const plan = planTaskRisk('重启 demo 服务', 'R1')
  return plan.risk === 'R3'
    && plan.reasons[0] === 'svc-start:dsh-wfxm-managed-demo.service'
    && plan.assertions.length === 2
    && plan.assertions[0].kind === 'unit_restarted'
    && plan.assertions[0].spec.unit === 'dsh-wfxm-managed-demo.service'
    && plan.assertions[1].kind === 'service_active'
    && plan.assertions[1].spec.unit === 'dsh-wfxm-managed-demo.service'
})

check('显式托管 unit 原样使用', () => {
  const plan = planTaskRisk('请重启 dsh-wfxm-managed-api.service', 'R1')
  assert.equal(plan.risk, 'R3')
  const kinds = plan.assertions.map((item) => item.kind)
  assert.deepEqual(kinds, ['unit_restarted', 'service_active'])
  for (const item of plan.assertions) {
    assert.equal(item.spec.unit, 'dsh-wfxm-managed-api.service')
  }
  return true
})

check('「启动」同样升 R3（start 与 restart 都有 unit_restarted + service_active 判据）', () => {
  const plan = planTaskRisk('启动 api service', 'R1')
  return plan.risk === 'R3'
    && plan.assertions.length === 2
    && plan.assertions[0].kind === 'unit_restarted'
    && plan.assertions[1].kind === 'service_active'
    && plan.assertions.every((item) => item.spec.unit === 'dsh-wfxm-managed-api.service')
})

check('「帮我重启一下 demo 服务」容忍口语插入', () => {
  return planTaskRisk('帮我重启一下 demo 服务', 'R1').risk === 'R3'
})

check('只读问句不升级：「重启后的服务状态怎么样」', () => {
  const plan = planTaskRisk('重启后的服务状态怎么样', 'R1')
  return plan.risk === 'R1' && plan.assertions.length === 0 && plan.reasons.length === 0
})

check('「看看 demo 服务状态」不升级', () => {
  return planTaskRisk('看看 demo 服务状态', 'R1').risk === 'R1'
})

check('停止不升级：无 service_inactive 判据，不做无判据的 R3', () => {
  return planTaskRisk('停止 demo 服务', 'R1').risk === 'R1'
})

check('容器不升级：service_active 只验证 systemd unit', () => {
  return planTaskRisk('重启 demo 容器', 'R1').risk === 'R1'
})

check('未写 .service 且没有「服务」名词：保守不升级', () => {
  return planTaskRisk('重启 dsh-wfxm-managed-api', 'R1').risk === 'R1'
})

check('基线已是 R2/R3 时只透传，不重复加断言', () => {
  const r2 = planTaskRisk('重启 demo 服务', 'R2')
  const r3 = planTaskRisk('重启 demo 服务', 'R3')
  return r2.risk === 'R2' && r2.assertions.length === 0
    && r3.risk === 'R3' && r3.assertions.length === 0
})

check('规则层只升不降：R0 的真实服务操作也会升到 R3', () => {
  return planTaskRisk('重启 demo 服务', 'R0').risk === 'R3'
})

check('「把这两封邮件归档」升 R2，并带 mail_archived（folder 省略=适配器默认）', () => {
  const plan = planTaskRisk('把这两封邮件归档一下', 'R1')
  assert.equal(plan.risk, 'R2')
  assert.deepEqual(plan.reasons, ['mail-archive'])
  assert.equal(plan.assertions.length, 1)
  assert.equal(plan.assertions[0].kind, 'mail_archived')
  assert.equal(plan.assertions[0].spec.minCount, 1)
  assert.equal(plan.assertions[0].spec.folder, undefined)
  return true
})

check('「归档 uid 1411137890」也识别为归档操作', () => {
  return planTaskRisk('归档 uid 1411137890', 'R1').risk === 'R2'
})

check('只读句式不升级：查看归档邮件 / 归档邮件里有什么 / 归档夹', () => {
  for (const text of ['查看归档邮件', '归档邮件里有什么', '归档夹里还有几封', '看看归档邮件']) {
    assert.equal(planTaskRisk(text, 'R1').risk, 'R1', text)
    assert.equal(isMailArchiveIntent(text), false, text)
  }
  return true
})

check('规则叠加：归档 + 写绝对路径同时保留两条断言', () => {
  const plan = planTaskRisk('把邮件归档，并把结果写入 /var/lib/dsh-wfxm/workspace/report.txt', 'R1')
  assert.equal(plan.risk, 'R2')
  assert.deepEqual(plan.reasons.sort(), ['file-write:/var/lib/dsh-wfxm/workspace/report.txt', 'mail-archive'])
  const kinds = plan.assertions.map((item) => item.kind).sort()
  assert.deepEqual(kinds, ['file_exists', 'mail_archived'])
  return true
})

check('managedUnitFor 只认托管前缀', () => {
  assert.equal(managedUnitFor('重启 dsh-wfxm-managed-api.service'), 'dsh-wfxm-managed-api.service')
  return managedUnitFor('重启 nginx 服务') === 'dsh-wfxm-managed-nginx.service'
})

check('「发送邮件给 owner@example.com」升 R3，并带 mail_sent', () => {
  const plan = planTaskRisk('发送邮件｜收件人：owner@example.com｜主题：周报｜正文：见附件', 'R1')
  assert.equal(plan.risk, 'R3')
  assert.deepEqual(plan.reasons, ['mail-send'])
  assert.deepEqual(plan.assertions.map((item) => item.kind), ['mail_sent'])
  assert.equal(plan.assertions[0].spec.minCount, 1)
  assert.equal(isMailSendIntent('给张三发一封邮件'), true)
  return true
})

check('「起草/保存草稿」升 R2，并带 mail_drafted', () => {
  const plan = planTaskRisk('起草邮件｜收件人：a@example.com｜主题：改期｜正文：改到周五', 'R1')
  assert.equal(plan.risk, 'R2')
  assert.deepEqual(plan.reasons, ['mail-draft'])
  assert.deepEqual(plan.assertions.map((item) => item.kind), ['mail_drafted'])
  assert.equal(isMailDraftIntent('把邮件保存为草稿'), true)
  return true
})

check('发送/草稿的问句与否定不升级', () => {
  for (const text of ['查看已发送邮件', '发送记录里有什么', '有没有发送成功', '怎么发邮件', '不要发送这封邮件', '别发邮件了']) {
    assert.equal(planTaskRisk(text, 'R1').risk, 'R1', text)
  }
  for (const text of ['看看草稿箱', '草稿夹里有几封', '列出草稿']) {
    assert.equal(planTaskRisk(text, 'R1').risk, 'R1', text)
  }
  return true
})

check('「创建日程」升 R2，并带 calendar_event 断言', () => {
  const plan = planTaskRisk('创建日程｜标题：周会｜开始：2026-11-21T09:00:00+08:00｜结束：2026-11-21T10:00:00+08:00', 'R1')
  assert.equal(plan.risk, 'R2')
  assert.deepEqual(plan.reasons, ['calendar-write'])
  assert.deepEqual(plan.assertions.map((item) => item.kind), ['calendar_event'])
  assert.equal(plan.assertions[0].spec.minCount, 1)
  assert.equal(plan.assertions[0].spec.windowDays, 7)
  assert.equal(isCalendarWriteIntent('把明天的日程改到下午'), true)
  assert.equal(isCalendarWriteIntent('安排一个会议'), false)
  return true
})

check('「安排一个日程/约个日程」也升级', () => {
  assert.equal(planTaskRisk('明天上午安排一个日程', 'R1').risk, 'R2')
  assert.equal(planTaskRisk('帮我约明天下午的日程', 'R1').risk, 'R2')
  return true
})

check('日程只读与问句不升级', () => {
  for (const text of [
    '查看今天的日程',
    '看看这周有什么安排',
    '明天有日程吗',
    '今天有几个会议',
    '日程里有哪些事情',
    '不要创建日程',
  ]) {
    assert.equal(planTaskRisk(text, 'R1').risk, 'R1', text)
    assert.equal(isCalendarWriteIntent(text), false, text)
  }
  return true
})

check('「给团队发消息」升 R3，并带 im_sent（S-AX）', () => {
  const plan = planTaskRisk('给团队发消息：明天10点开会，请确认。', 'R1')
  assert.equal(plan.risk, 'R3')
  assert.deepEqual(plan.reasons, ['im-send'])
  assert.deepEqual(plan.assertions.map((item) => item.kind), ['im_sent'])
  assert.equal(plan.assertions[0].spec.minCount, 1)
  assert.equal(isImSendIntent('把旅行行程同步给同行人'), true)
  assert.equal(isImSendIntent('用 im 给会话 oc_fbe1335bb4d26ea1803f9f7e5339cf7c 发一条消息：测试'), true)
  assert.equal(isImSendIntent('发消息给团队'), true)
  return true
})

check('发消息的问句 / 否定 / 原则陈述不升级', () => {
  for (const text of [
    '查看已发送消息',
    '发送记录里有什么',
    '怎么发消息',
    '不要发消息给团队',
    '执行删除、迁移、部署、发消息、付款前必须让我确认。',
  ]) {
    assert.equal(planTaskRisk(text, 'R1').risk, 'R1', text)
    assert.equal(isImSendIntent(text), false, text)
  }
  return true
})

check('发送 + 归档同时出现时保留两条断言且风险取 R3', () => {
  const plan = planTaskRisk('把邮件归档，并发送邮件给 a@example.com', 'R1')
  assert.equal(plan.risk, 'R3')
  assert.deepEqual(plan.reasons.sort(), ['mail-archive', 'mail-send'])
  assert.deepEqual(plan.assertions.map((item) => item.kind).sort(), ['mail_archived', 'mail_sent'])
  return true
})

check('全角括号/引号里的绝对路径也升 R2（2026-12-11：「（/etc/…）」被判 R1 直接执行）', () => {
  for (const text of [
    '把配置写到（/etc/dsh-wfxm/conf/app.yaml）',
    '把端口写成（/etc/dsh-wfxm/app.conf）',
    '生成「/tmp/report.txt」',
    '保存到【/var/log/dsh-wfxm/app.log】',
    '结果写入《/etc/dsh-wfxm/app.conf》',
    '写到 /tmp/report.csv，然后告诉我',
  ]) {
    const plan = planTaskRisk(text, 'R1')
    assert.equal(plan.risk, 'R2', text)
    assert.equal(plan.assertions[0].kind, 'file_exists', text)
  }
  return true
})

check('双输入：模型改写成「整理配置」也不丢原话里的 /etc 路径', () => {
  const intentOnly = planTaskRisk('整理配置文件', 'R1')
  const plan = planTaskRiskForTexts(
    '整理配置文件',
    '把配置写到（/etc/dsh-wfxm/conf/app.yaml）',
    'R1',
  )
  assert.equal(intentOnly.risk, 'R1')
  assert.equal(intentOnly.assertions.length, 0)
  assert.equal(plan.risk, 'R2')
  assert.deepEqual(plan.reasons, ['file-write:/etc/dsh-wfxm/conf/app.yaml'])
  assert.equal(plan.assertions.length, 1)
  assert.equal(plan.assertions[0].kind, 'file_exists')
  assert.equal(plan.assertions[0].spec.path, '/etc/dsh-wfxm/conf/app.yaml')
  return true
})

check('双输入：服务操作只出现在原话里也升 R3 并带两条断言', () => {
  const plan = planTaskRiskForTexts('重启服务', '帮我重启 dsh-wfxm-managed-api.service', 'R1')
  assert.equal(plan.risk, 'R3')
  assert.deepEqual(plan.reasons, ['svc-start:dsh-wfxm-managed-api.service'])
  assert.deepEqual(plan.assertions.map((item) => item.kind), ['unit_restarted', 'service_active'])
  return true
})

check('双输入不重复：同一路径只保留一条断言与一个理由', () => {
  const plan = planTaskRiskForTexts('写入 /tmp/report.txt', '请写入（/tmp/report.txt）', 'R1')
  assert.equal(plan.risk, 'R2')
  assert.equal(plan.reasons.length, 1)
  assert.equal(plan.assertions.length, 1)
  return true
})

check('双输入只升不降：基线 R2/R3 保持原级', () => {
  const r3 = planTaskRiskForTexts('查看磁盘', '写入 /tmp/a.txt', 'R3')
  const r2 = planTaskRiskForTexts('看看服务状态', '重启 demo 服务', 'R2')
  return r3.risk === 'R3' && r3.assertions.length === 0
    && r2.risk === 'R2' && r2.assertions.length === 0
})

check('没有原话时双输入等价于单输入', () => {
  const single = planTaskRisk('重启 demo 服务', 'R1')
  for (const source of [undefined, null, '', '   ', '重启 demo 服务']) {
    const plan = planTaskRiskForTexts('重启 demo 服务', source, 'R1')
    assert.equal(plan.risk, single.risk, String(source))
    assert.equal(plan.assertions.length, single.assertions.length, String(source))
    assert.deepEqual(plan.reasons, single.reasons, String(source))
  }
  return true
})

console.log(`\nrisk: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
