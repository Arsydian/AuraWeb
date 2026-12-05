-- Refresh-token reuse detection (see worker/api/v1/auth.ts, POST /auth/refresh).
--
-- The previous refresh token may be used once within the grace window, for a
-- phone that lost the last refresh response. These columns make that single
-- use enforceable and let a replayed token be recognized:
--
--   prev_used_at     when the previous token's one grace use happened
--                    (NULL = not used yet).
--   superseded_hash  the current token that a grace use replaced. If it comes
--                    back, two parties hold this device's tokens, so the
--                    device is signed out.

ALTER TABLE devices ADD COLUMN prev_used_at INTEGER;
ALTER TABLE devices ADD COLUMN superseded_hash TEXT;

CREATE INDEX devices_prev_refresh ON devices(prev_refresh_hash);
CREATE INDEX devices_superseded ON devices(superseded_hash);
