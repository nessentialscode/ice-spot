begin;
create table public.tally_accounts (
  company text not null,
  period date not null check (extract(day from period) = 1),
  through_date date not null check (through_date >= period and through_date < period + interval '1 month'),
  synced_at timestamptz not null default now(),
  ledgers jsonb not null check (jsonb_typeof(ledgers) = 'array' and jsonb_array_length(ledgers) > 0),
  vouchers jsonb not null check (jsonb_typeof(vouchers) = 'array'),
  primary key (company, period)
);
alter table public.tally_accounts enable row level security;
revoke all on public.tally_accounts from public, anon, authenticated;
grant select, insert, update on public.tally_accounts to service_role;
commit;
