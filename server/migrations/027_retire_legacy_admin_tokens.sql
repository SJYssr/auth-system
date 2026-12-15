-- 管理员会话已由 admin_sessions 管理。旧版凭证不再使用，保留管理员原始修改时间。
UPDATE admins SET token = NULL, updated_at = updated_at WHERE token IS NOT NULL;
