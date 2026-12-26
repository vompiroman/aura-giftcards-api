begin;

alter table public.orders add column admin_phone_guest boolean not null default false,
  add constraint orders_guest_contact check (
    not admin_phone_guest or (
      assigned_email is null and customer_user_id is null and partner_user_id is null
      and customer_whatsapp is not null and customer_whatsapp ~ '^[+]213[567][0-9]{8}$'
    )
  );

-- Guests are handled manually by the administrator. No purchase email job.
create or replace function public.queue_purchase_confirmation_email()
returns trigger language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  if not new.admin_phone_guest and new.payment_status = 'paid'
     and (tg_op = 'INSERT' or old.payment_status is distinct from 'paid') then
    new.purchase_email_requested_at := coalesce(new.purchase_email_requested_at, pg_catalog.now());
  end if;
  return new;
end;
$$;
revoke all on function public.queue_purchase_confirmation_email() from public, anon, authenticated;

create function public.create_admin_guest_phone_order(
  p_admin uuid, p_order_id text, p_phone text, p_amount numeric, p_item jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  if p_admin is null or p_phone is null or p_phone is distinct from private.dz_mobile(p_phone)
    or p_amount is null or p_amount <= 0 or nullif(p_item->>'name','') is null then
    return jsonb_build_object('result','invalid');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('admin-phone:' || p_phone, 0));
  if exists (
    select 1 from public.orders o where o.status = 'pending' and o.payment_status = 'unpaid'
      and o.admin_phone_guest and o.customer_whatsapp = p_phone
      and o.items @> jsonb_build_array(jsonb_build_object('name',p_item->>'name'))
  ) then
    return jsonb_build_object('result','duplicate');
  end if;
  -- The existing limit is keyed by email, so enforce it by number for guests.
  if (select count(*) from public.orders where admin_phone_guest and customer_whatsapp = p_phone
      and status = 'pending' and payment_status = 'unpaid' and created_at >= now() - interval '30 minutes') >= 3 then
    raise exception 'PENDING_ORDER_LIMIT';
  end if;
  insert into public.orders(order_id, admin_phone_guest, customer_user_id, assigned_email, customer_whatsapp,
      amount, subtotal_amount, discount_amount, items, status, payment_status, marketing_consent)
    values(p_order_id, true, null, null, p_phone, p_amount, p_amount, 0,
      jsonb_build_array(p_item), 'pending', 'unpaid', false);
  insert into public.audit_logs(actor_user_id, action, target_type, target_id, details)
    values(p_admin, 'admin_phone_order_create', 'order', p_order_id,
      jsonb_build_object('amount',p_amount,'offer',p_item->>'name','guest',true));
  return jsonb_build_object('result','created','order_id',p_order_id);
end;
$$;

revoke all on function public.create_admin_guest_phone_order(uuid,text,text,numeric,jsonb)
  from public, anon, authenticated;
grant execute on function public.create_admin_guest_phone_order(uuid,text,text,numeric,jsonb) to service_role;

commit;
