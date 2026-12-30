/** Tables of the index. Every statement is safe to run again. */
export const SCHEMA = `
create table if not exists idx_targets (
  chain_id int not null,
  kind text not null check (kind in ('token','wallet')),
  address text not null check (address = lower(address) and address ~ '^0x[0-9a-f]{40}$'),
  origin bigint not null default 0,
  low bigint,
  high bigint,
  high_hash text,
  span bigint not null default 1000000,
  rows bigint not null default 0,
  capped boolean not null default false,
  lease_until timestamptz,
  error text,
  created_at timestamptz not null default now(),
  synced_at timestamptz,
  primary key (chain_id, kind, address)
);
create table if not exists idx_transfers (
  chain_id int not null,
  block_number bigint not null,
  block_hash text not null,
  tx_hash text not null,
  log_index int not null,
  token text not null,
  "from" text not null,
  "to" text not null,
  value numeric(78,0) not null,
  at timestamptz not null,
  primary key (chain_id, tx_hash, log_index)
);
create index if not exists idx_transfers_token on idx_transfers(chain_id, token, block_number desc);
create index if not exists idx_transfers_from on idx_transfers(chain_id, "from", block_number desc);
create index if not exists idx_transfers_to on idx_transfers(chain_id, "to", block_number desc);
create table if not exists idx_tokens (
  chain_id int not null,
  address text not null,
  name text,
  symbol text,
  decimals int,
  checked_at timestamptz not null default now(),
  primary key (chain_id, address)
);
create table if not exists idx_txs (
  chain_id int not null,
  hash text not null,
  block_number bigint not null,
  at timestamptz not null,
  "from" text not null,
  "to" text,
  created text,
  value numeric(78,0) not null,
  fee numeric(78,0),
  status text,
  method text,
  primary key (chain_id, hash)
);
`;
