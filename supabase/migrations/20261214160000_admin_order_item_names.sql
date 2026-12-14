-- Administrator order list: filter by service in the database, before the
-- count and the pagination. Until now the API read a capped batch of orders
-- and filtered it in memory, so a matching order beyond the batch (Supabase
-- returns at most max_rows rows) vanished from the list and from the totals.
--
-- PostgREST exposes this function as a computed field of orders: the API
-- filters with admin_item_names=ilike.*netflix* together with its other
-- filters, count=exact and its range.
--
-- The names follow the rule of the previous in-memory filter: for each item,
-- its "name", or else its "service". Items stored as a JSON array, or by older
-- code as a JSON string holding that array, are both read; anything else
-- yields an empty string. Names are lowercased and separated by line breaks.
create function public.admin_item_names(o public.orders)
returns text language plpgsql immutable set search_path = '' as $$
declare
  v_items jsonb := o.items;
begin
  if jsonb_typeof(v_items) = 'string' then
    begin
      v_items := (v_items #>> '{}')::jsonb;
    exception when others then
      return '';
    end;
  end if;
  if jsonb_typeof(v_items) is distinct from 'array' then
    return '';
  end if;
  return coalesce((
    select string_agg(lower(coalesce(nullif(item.value->>'name', ''), item.value->>'service', '')), E'\n')
    from jsonb_array_elements(v_items) as item(value)
  ), '');
end $$;

revoke all on function public.admin_item_names(public.orders) from public, anon, authenticated;
grant execute on function public.admin_item_names(public.orders) to service_role;
