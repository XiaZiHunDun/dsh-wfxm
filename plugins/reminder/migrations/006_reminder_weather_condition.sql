-- S-AJ: 天气条件提醒（docs/34 §四 `reminder.conditional.weather`）。
-- 到点时用注入的预报端口判定「该城市目标日期有没有雨/雪」：命中才投递；
-- 明确不命中就置 `fallback_used = 1` 结束（静默跳过）；判定不了（无端口/查询失败）
-- 按普通提醒发出。天气条件只允许一次性提醒，三列对普通/日历条件提醒保持 NULL。
ALTER TABLE reminders ADD COLUMN condition_location TEXT;
ALTER TABLE reminders ADD COLUMN condition_precip TEXT;
ALTER TABLE reminders ADD COLUMN condition_date TEXT;
