-- Replaces the legacy plaintext uniqueness guarantee for lookup within an application.
ALTER TABLE cards ADD UNIQUE INDEX uk_cards_app_hash (app_id, card_hash);
