CREATE TABLE sessions (id uuid PRIMARY KEY, user_id uuid, expires_at timestamptz);
CREATE TABLE tokens (id uuid PRIMARY KEY, user_id uuid, expires_at timestamptz);
