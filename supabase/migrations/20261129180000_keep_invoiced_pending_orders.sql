-- The pending-order limit used to delete the customer's unpaid orders older
-- than 30 minutes before counting. That removed orders whose SlickPay invoice
-- could still be paid, so a late payment reached the webhook without any order.
--
-- The limit now only counts the customer's recent unpaid orders. Removing
-- stale orders stays the job of expire_unpaid_slickpay_order, which requires a
-- fresh provider observation before deleting an invoiced order.
begin;

create or replace function public.enforce_pending_unpaid_order_limit()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_pending integer;
begin
  if new.status = 'pending' and new.payment_status = 'unpaid' then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(pg_catalog.lower(coalesce(new.assigned_email, '')), 0)
    );

    select count(*)
      into current_pending
      from public.orders
     where pg_catalog.lower(assigned_email) = pg_catalog.lower(new.assigned_email)
       and status = 'pending'
       and payment_status = 'unpaid'
       and created_at >= pg_catalog.now() - interval '30 minutes';

    if current_pending >= 3 then
      raise exception using
        errcode = 'P0001',
        message = 'PENDING_ORDER_LIMIT';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_pending_unpaid_order_limit() from public, anon, authenticated;
grant execute on function public.enforce_pending_unpaid_order_limit() to service_role;

drop trigger if exists orders_pending_unpaid_limit_trigger on public.orders;
create trigger orders_pending_unpaid_limit_trigger
before insert on public.orders
for each row
execute function public.enforce_pending_unpaid_order_limit();

commit;
