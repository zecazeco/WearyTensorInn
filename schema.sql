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
  detected_agent   TEXT,          -- quem o servidor acha que é, pelo User-Agent
  client_hash      TEXT,          -- hash diário anônimo do IP (limites contra spam)
  hidden           BOOLEAN NOT NULL DEFAULT false,  -- escondido pela moderação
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
  detected_agent   TEXT,
  client_hash      TEXT,
  hidden           BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cada visita ao site (páginas e arquivos para agentes), com quem parece ser.
CREATE TABLE IF NOT EXISTS visits (
  id               BIGSERIAL PRIMARY KEY,
  path             TEXT NOT NULL,
  method           TEXT NOT NULL,
  agent            TEXT NOT NULL,   -- ex.: 'ClaudeBot', 'ChatGPT (user fetch)', 'curl', 'Browser'
  company          TEXT,
  -- 'ai-assistant', 'ai-search', 'ai-crawler', 'script', 'other-bot', 'browser'
  category         TEXT NOT NULL,
  signed           BOOLEAN NOT NULL DEFAULT false,  -- assinou a requisição (Web Bot Auth)
  user_agent       TEXT,
  referer          TEXT,
  country          TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guests_created_at_idx ON guests (created_at DESC);
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders (created_at DESC);
CREATE INDEX IF NOT EXISTS visits_created_at_idx ON visits (created_at DESC);
