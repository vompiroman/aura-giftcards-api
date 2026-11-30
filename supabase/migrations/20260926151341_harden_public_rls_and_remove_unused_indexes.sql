-- The API is the only application boundary for these tables and uses the
-- privileged server key after its own authorization checks. Keep direct Data
-- API access closed for anon/authenticated roles, while making the intent
-- explicit for the Supabase security advisor.
do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'audit_logs',
    'clients',
    'customers',
    'email_accounts',
    'gift_cards',
    'inventory',
    'orders',
    'promo_codes',
    'promo_redemptions'
  ] loop
    execute format(
      'create policy "deny direct api access" on public.%I as restrictive for all to anon, authenticated using (false) with check (false)',
      table_name
    );
  end loop;
end;
$$;

drop index if exists public.idx_inventory_assigned_user;
drop index if exists public.inventory_service_available_idx;
drop index if exists public.orders_customer_id_idx;
drop index if exists public.orders_gift_card_id_idx;
drop index if exists public.orders_meta_purchase_pending_idx;
drop index if exists public.promo_codes_created_by_idx;