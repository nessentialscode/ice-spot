begin;
create schema if not exists tally_private;
revoke all on schema tally_private from public, anon, authenticated;
create table tally_private.connectors(company text primary key, token_hash bytea not null);
grant select on public.tally_accounts to authenticated;
create policy tally_super_admin_read on public.tally_accounts for select to authenticated using (public.is_super_admin());
create function public.sync_tally_month(company_name text, connector_token text, snapshot jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from tally_private.connectors c where c.company = company_name and
    c.token_hash = pg_catalog.sha256(pg_catalog.convert_to(connector_token,'UTF8'))) then
    raise exception 'Invalid connector' using errcode='42501';
  end if;
  if snapshot->>'company' is distinct from company_name or pg_column_size(snapshot)>4000000 then raise exception 'Invalid snapshot'; end if;
  insert into public.tally_accounts(company,period,through_date,ledgers,vouchers)
  values(company_name,(snapshot->>'period')::date,(snapshot->>'through_date')::date,snapshot->'ledgers',snapshot->'vouchers')
  on conflict(company,period) do update set through_date=excluded.through_date, ledgers=excluded.ledgers, vouchers=excluded.vouchers,synced_at=now();
end;
$$;
revoke all on function public.sync_tally_month(text,text,jsonb) from public, authenticated;
grant execute on function public.sync_tally_month(text,text,jsonb) to anon;
commit;
