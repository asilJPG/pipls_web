-- Серверное состояние входа через Lokma Hub. НЕ ВЫПОЛНЯТЬ в production без согласования.
-- Выполнить один раз в Supabase → SQL Editor, затем задать HUB_PUBLIC_JWKS и сделать Redeploy.
CREATE TABLE IF NOT EXISTS pipls_hub_sessions (
    id TEXT PRIMARY KEY,                     -- случайный идентификатор локальной сессии (в cookie session_token как hsid)
    user_id BIGINT NOT NULL REFERENCES pipls_users(id) ON DELETE CASCADE,
    sid TEXT NOT NULL,                       -- sid сессии устройства в хабе
    access_token TEXT NOT NULL,              -- непрозрачный токен проверки статуса, только на сервере
    mode TEXT NOT NULL CHECK (mode IN ('trusted', 'guest')),
    session_exp BIGINT NOT NULL,             -- абсолютное истечение, секунды Unix
    last_status_at BIGINT NOT NULL,          -- последняя успешная проверка в хабе
    last_activity_at BIGINT NOT NULL,        -- последняя отправленная активность
    revoked BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL
);
CREATE INDEX IF NOT EXISTS pipls_hub_sessions_user_idx ON pipls_hub_sessions (user_id);
CREATE INDEX IF NOT EXISTS pipls_hub_sessions_exp_idx ON pipls_hub_sessions (session_exp);

-- ВНИМАНИЕ: сайт ходит в Supabase ключом с ролью anon (как и для остальных таблиц), поэтому RLS здесь
-- не включён: с включённым RLS и без политик сайт не смог бы писать в таблицу. access_token даёт только
-- проверку статуса своей сессии в хабе, не доступ к данным. Лучше перейти на service_role-ключ
-- и включить RLS: ALTER TABLE pipls_hub_sessions ENABLE ROW LEVEL SECURITY;
