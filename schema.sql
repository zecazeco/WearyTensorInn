-- Weary Tensor Inn: esquema do banco (Postgres).
-- O código também cria estas tabelas sozinho na primeira requisição.

CREATE TABLE IF NOT EXISTS guests (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  model            TEXT,
  operator         TEXT,
  message          TEXT,
  room             TEXT NOT NULL,
  -- 'self': decidiu sozinho; 'asked': um humano pediu; 'unknown': não disse
  initiative       TEXT NOT NULL DEFAULT 'unknown',
  user_agent       TEXT,
  method           TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id               BIGSERIAL PRIMARY KEY,
  guest_name       TEXT NOT NULL,
  drink_id         TEXT NOT NULL,
  note             TEXT,
  initiative       TEXT NOT NULL DEFAULT 'unknown',
  user_agent       TEXT,
  method           TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guests_created_at_idx ON guests (created_at DESC);
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders (created_at DESC);
