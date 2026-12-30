-- v3：个人主日历的本地参与人名单（仅本地记录，不发送外部邀请）。
ALTER TABLE calendar_events ADD COLUMN attendees TEXT;
