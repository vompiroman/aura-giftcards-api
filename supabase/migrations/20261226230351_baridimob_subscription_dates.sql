begin;

-- Subscription period and actual activation time are independent. No backfill.
alter table public.orders add column subscription_starts_on date,
  add constraint orders_baridimob_period check (subscription_starts_on is null or (
    baridimob_received_on is not null and subscription_starts_on = baridimob_received_on
    and expires_at is not null and expires_at > (subscription_starts_on::timestamp at time zone 'Africa/Algiers')
  ));

-- Confirm payment and record its calendar period atomically, even when stock
-- is unavailable or the service needs a later manual activation.
create function public.confirm_baridimob_subscription(
  p_order_id text, p_amount numeric, p_reference_hash text, p_admin uuid, p_invoice_id text,
  p_received_on date, p_months integer, p_revision integer
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  receipt date := coalesce(p_received_on, (now() at time zone 'Africa/Algiers')::date);
  current_order public.orders%rowtype;
  previous_expiry timestamptz;
  expiry timestamptz;
  result jsonb;
begin
  select * into current_order from public.orders where order_id=p_order_id for update;
  if not found or current_order.activation_revision is distinct from p_revision
      or p_months is null or p_months not between 1 and 120 then
    return jsonb_build_object('result','conflict');
  end if;
  if current_order.renewal_order_id is not null then
    select expires_at into previous_expiry from public.orders
      where order_id=current_order.renewal_order_id and order_id<>p_order_id
        and customer_user_id=current_order.customer_user_id and payment_status='paid'
        and status in ('active','completed') for update;
    if not found then return jsonb_build_object('result','conflict'); end if;
  end if;

  result := public.confirm_dated_baridimob_payment(p_order_id,p_amount,p_reference_hash,p_admin,p_invoice_id,receipt);
  if result->>'result' is distinct from 'confirmed' then return result; end if;

  -- PostgreSQL clamps month ends, e.g. Jan 31 + one month = Feb 28/29.
  expiry := (greatest(receipt::timestamp, previous_expiry at time zone 'Africa/Algiers')
             + make_interval(months=>p_months)) at time zone 'Africa/Algiers';
  update public.orders set subscription_starts_on=receipt, expires_at=expiry where order_id=p_order_id;
  return jsonb_set(result,'{order}', (result->'order') || jsonb_build_object(
    'subscription_starts_on',receipt,'expires_at',expiry));
end;
$$;

revoke all on function public.confirm_baridimob_subscription(text,numeric,text,uuid,text,date,integer,integer)
  from public, anon, authenticated;
grant execute on function public.confirm_baridimob_subscription(text,numeric,text,uuid,text,date,integer,integer)
  to service_role;

commit;
