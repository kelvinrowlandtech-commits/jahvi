-- 007: browser engine release. Safe to run more than once.
-- (The app also applies the column upgrades by itself on start-up; this file is for people who prefer to run it by hand.)

ALTER TABLE users          ADD COLUMN IF NOT EXISTS has_purchased BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE effect_presets ADD COLUMN IF NOT EXISTS shader_src      TEXT NOT NULL DEFAULT '';
ALTER TABLE effect_presets ADD COLUMN IF NOT EXISTS global_params   TEXT NOT NULL DEFAULT '{}';
ALTER TABLE effect_presets ADD COLUMN IF NOT EXISTS headshot_params TEXT NOT NULL DEFAULT '{}';
ALTER TABLE credit_packs   ADD COLUMN IF NOT EXISTS display_usd_minor INTEGER;
ALTER TABLE credit_packs   ADD COLUMN IF NOT EXISTS audience VARCHAR(8) NOT NULL DEFAULT 'local';

-- everybody who already paid keeps "no watermark"
UPDATE users SET has_purchased = true
 WHERE has_purchased = false
   AND EXISTS (SELECT 1 FROM payments p WHERE p.user_id = users.id AND p.status = 'success');

-- New tables (devices, detection_holds, beat_sets, export_tokens, song_suggestions) are created automatically
-- by the app on start-up. Then run:  python seed_packs.py   python seed_effects.py   python seed_songs.py

-- OPTIONAL clean-up, run only when you are happy with the new version (these are no longer used):
--   DROP TABLE IF EXISTS signup_security;   -- the old per-IP signup table. IP addresses are no longer stored.
--   DROP TABLE IF EXISTS jobs;              -- the old render queue
