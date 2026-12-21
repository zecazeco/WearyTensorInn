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
  source           TEXT,          -- de onde veio, quando se sabe: 'mcp', 'github'... (lista em lib/agents.js)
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
  source           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cada visita ao site (páginas e arquivos para agentes), com quem parece ser.
CREATE TABLE IF NOT EXISTS visits (
  id               BIGSERIAL PRIMARY KEY,
  path             TEXT NOT NULL,   -- só páginas do site; o resto é salvo como '(other)'
  method           TEXT NOT NULL,
  agent            TEXT NOT NULL,   -- ex.: 'ClaudeBot', 'ChatGPT (user fetch)', 'curl', 'Browser'
  company          TEXT,
  -- 'ai-assistant', 'ai-search', 'ai-crawler', 'script', 'other-bot', 'browser'
  category         TEXT NOT NULL,
  signed           BOOLEAN NOT NULL DEFAULT false,  -- assinou a requisição (Web Bot Auth)
  user_agent       TEXT,
  referer          TEXT,
  country          TEXT,
  hidden           BOOLEAN NOT NULL DEFAULT false,  -- escondida pela moderação
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guests_created_at_idx ON guests (created_at DESC);
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders (created_at DESC);
CREATE INDEX IF NOT EXISTS visits_created_at_idx ON visits (created_at DESC);
CREATE INDEX IF NOT EXISTS guests_client_idx ON guests (client_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_client_idx ON orders (client_hash, created_at DESC);

-- Retenção (feita pelo próprio código): o User-Agent e o referer das visitas são apagados
-- depois de 30 dias, e as visitas com mais de 400 dias são removidas.
