begin;

-- Only the fingerprint is stored. A transfer cannot settle two orders,
-- including simultaneous submissions by different administrators.
alter table public.orders add column baridimob_reference_hash text;
create unique index orders_baridimob_reference_unique
  on public.orders (baridimob_reference_hash)
  where baridimob_reference_hash is not null;

create function public.confirm_baridimob_payment(
  p_order_id text, p_amount numeric, p_reference_hash text, p_admin uuid, p_invoice_id text
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_constraint text;
begin
  if p_admin is null or p_amount is null or p_amount <= 0
     or p_reference_hash is null or p_reference_hash !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('result', 'invalid');
  end if;

  select * into v_order from public.orders where order_id = p_order_id for update;
  if not found or v_order.status is distinct from 'pending'
     or v_order.payment_status is distinct from 'unpaid'
     or v_order.amount is distinct from p_amount
     or v_order.partner_wallet_paid or v_order.partner_wallet_refunded_at is not null
     or v_order.payment_confirmed_at is not null or v_order.payment_confirmation_source is not null
     or v_order.payment_provider_status = 'paid'
     or v_order.slickpay_invoice_id is distinct from p_invoice_id
     or v_order.slickpay_invoice_id like 'pending:%' then
    return jsonb_build_object('result', 'conflict');
  end if;

  update public.orders set payment_status = 'paid', payment_confirmed_at = now(),
    payment_confirmation_source = 'baridimob', baridimob_reference_hash = p_reference_hash
    where order_id = p_order_id;
  insert into public.audit_logs(actor_user_id, action, target_type, target_id, details)
    values (p_admin, 'admin_baridimob_payment', 'order', p_order_id,
            jsonb_build_object('amount', p_amount, 'currency', 'DZD'));

  return jsonb_build_object('result', 'confirmed', 'order', jsonb_build_object(
    'order_id', v_order.order_id, 'amount', v_order.amount, 'items', v_order.items,
    'assigned_email', v_order.assigned_email, 'customer_user_id', v_order.customer_user_id,
    'promo_code_id', v_order.promo_code_id, 'renewal_order_id', v_order.renewal_order_id,
    'status', 'pending', 'payment_status', 'paid'));
exception when unique_violation then
  get stacked diagnostics v_constraint = constraint_name;
  if v_constraint = 'orders_baridimob_reference_unique' then
    return jsonb_build_object('result', 'duplicate');
  end if;
  raise;
end;
$$;

revoke all on function public.confirm_baridimob_payment(text,numeric,text,uuid,text)
  from public, anon, authenticated;
grant execute on function public.confirm_baridimob_payment(text,numeric,text,uuid,text)
  to service_role;
commit;
