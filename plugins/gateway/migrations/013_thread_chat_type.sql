-- S-BT (docs/16 §12.243): remember a thread's channel chat type so group replies
-- can quote the owner's message and @ them. Nullable: existing rows and channels
-- that never report `chat_type` keep NULL (treated as unknown, never decorated).
ALTER TABLE threads ADD COLUMN chat_type TEXT;
