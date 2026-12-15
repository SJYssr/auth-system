ALTER TABLE webhook_deliveries ADD COLUMN event_id CHAR(36) NULL;
ALTER TABLE webhook_deliveries ADD COLUMN lease_token CHAR(36) NULL;
ALTER TABLE webhook_deliveries ADD UNIQUE KEY uq_hook_event (webhook_id,event_id);
