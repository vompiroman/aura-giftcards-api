begin;

-- The bank's calendar date is distinct from when the operator actually confirmed payment.
alter table public.orders add column baridimob_received_on date,
  add constraint orders_baridimob_received_check check (baridimob_received_on is null or (
    payment_confirmation_source is not distinct from 'baridimob'
    and payment_confirmed_at is not null
    and baridimob_received_on <= (payment_confirmed_at at time zone 'Africa/Algiers')::date
  ));

create function public.confirm_dated_baridimob_payment(
  p_order_id text, p_amount numeric, p_reference_hash text, p_admin uuid, p_invoice_id text, p_received_on date
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_constraint text;
begin
  if p_received_on is null or not isfinite(p_received_on)
     or p_received_on > (now() at time zone 'Africa/Algiers')::date
     or p_received_on < date '0001-01-01' then
    return jsonb_build_object('result','invalid_date');
  end if;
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
    baridimob_received_on = p_received_on,
    payment_confirmation_source = 'baridimob', baridimob_reference_hash = p_reference_hash
    where order_id = p_order_id;
  insert into public.audit_logs(actor_user_id, action, target_type, target_id, details)
    values (p_admin, 'admin_baridimob_payment', 'order', p_order_id,
            jsonb_build_object('amount', p_amount, 'currency', 'DZD', 'received_on', p_received_on));

  return jsonb_build_object('result', 'confirmed', 'order', jsonb_build_object(
    'order_id', v_order.order_id, 'amount', v_order.amount, 'items', v_order.items,
    'assigned_email', v_order.assigned_email, 'customer_user_id', v_order.customer_user_id,
    'promo_code_id', v_order.promo_code_id, 'renewal_order_id', v_order.renewal_order_id,
    'status', 'pending', 'payment_status', 'paid', 'baridimob_received_on', p_received_on));
exception when unique_violation then
  get stacked diagnostics v_constraint = constraint_name;
  if v_constraint = 'orders_baridimob_reference_unique' then
    return jsonb_build_object('result', 'duplicate');
  end if;
  raise;
end;
$$;

-- Keep older clients and the rolling deployment compatible.
create or replace function public.confirm_baridimob_payment(
  p_order_id text, p_amount numeric, p_reference_hash text, p_admin uuid, p_invoice_id text
) returns jsonb language sql security invoker set search_path = '' as $$
  select public.confirm_dated_baridimob_payment(p_order_id,p_amount,p_reference_hash,p_admin,p_invoice_id,
    (now() at time zone 'Africa/Algiers')::date)
$$;

-- A single inclusive calendar for the default dashboard and custom CSV periods.
create function public.admin_dashboard_between(p_start date, p_end date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with sales as (
    select amount, payment_status, status,
      coalesce(baridimob_received_on, ((created_at at time zone 'UTC') at time zone 'Africa/Algiers')::date) as day
    from public.orders
  ), summary as (
    select jsonb_build_object(
      'revenue_total', coalesce(sum(amount) filter (where payment_status='paid'),0),
      'revenue_period', coalesce(sum(amount) filter (where payment_status='paid' and day between p_start and p_end),0),
      'revenue_today', coalesce(sum(amount) filter (where payment_status='paid' and day=(now() at time zone 'Africa/Algiers')::date),0),
      'paid_orders_total', count(*) filter (where payment_status='paid'),
      'paid_orders_period', count(*) filter (where payment_status='paid' and day between p_start and p_end),
      'average_order', coalesce(round(avg(amount) filter (where payment_status='paid')::numeric,2),0),
      'unpaid_orders', count(*) filter (where payment_status='unpaid'),
      'failed_payments', count(*) filter (where payment_status='failed'),
      'activation_pending', count(*) filter (where payment_status='paid' and status='pending')
    ) as value from sales
  ), days as (
    select p_start + n as day from generate_series(0,least(p_end-p_start,365)) as n
  ), daily as (
    select d.day, coalesce(sum(s.amount),0) as revenue, count(s.day) as sales
    from days d left join sales s on s.day=d.day and s.payment_status='paid' group by d.day
  ), stock as (
    select s.service, count(i.id) as total, count(i.id) filter (where not i.is_used) as available,
      count(i.id) filter (where i.is_used) as assigned
    from (values ('netflix'),('spotify'),('crunchyroll')) as s(service)
    left join public.inventory i on lower(i.service)=s.service group by s.service
  )
  select jsonb_build_object('summary',(select value from summary),
    'revenue_by_day',(select jsonb_agg(jsonb_build_object('date',day,'revenue',revenue,'sales',sales) order by day) from daily),
    'stock',(select jsonb_agg(to_jsonb(s) order by service) from stock s))
  where p_end-p_start between 0 and 365
$$;

create or replace function public.get_admin_dashboard_metrics(p_days integer default 30)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select public.admin_dashboard_between(today - (greatest(7,least(coalesce(p_days,30),365))-1),today)
  from (select (now() at time zone 'Africa/Algiers')::date as today) as calendar
$$;

revoke all on function public.confirm_dated_baridimob_payment(text,numeric,text,uuid,text,date),
  public.confirm_baridimob_payment(text,numeric,text,uuid,text),
  public.admin_dashboard_between(date,date), public.get_admin_dashboard_metrics(integer)
  from public, anon, authenticated;
grant execute on function public.confirm_dated_baridimob_payment(text,numeric,text,uuid,text,date),
  public.confirm_baridimob_payment(text,numeric,text,uuid,text),
  public.admin_dashboard_between(date,date), public.get_admin_dashboard_metrics(integer) to service_role;

commit;
