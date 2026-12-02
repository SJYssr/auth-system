UPDATE admin_sessions s JOIN admins a ON a.id = s.admin_id
SET s.revoked_at = NOW(), s.revoke_reason = 'account_disabled'
WHERE a.status = 'disabled' AND s.revoked_at IS NULL;
