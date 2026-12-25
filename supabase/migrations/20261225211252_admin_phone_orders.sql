begin;

-- Only administrators (through the API) can search by contact number.
create schema if not exists private;
grant usage on schema private to service_role;

create function private.dz_mobile(p_value text)
returns text language sql immutable strict set search_path = '' as $$
  select '+213' || substring(
    regexp_replace(p_value, '[ .()/-]', '', 'g')
    from '^(?:(?:[+]|00)?213)?0?([567][0-9]{8})$'
  )
$$;

-- Phone metadata is editable. It is a search hint, never proof of ownership.
-- Limit privileged Auth access to a single contact field, with no writes.
create function private.order_contact_phone(p_customer uuid)
returns text language sql stable security definer set search_path = '' as $$
  select private.dz_mobile(u.raw_user_meta_data->>'phone') from auth.users u
  where u.id = p_customer and u.email_confirmed_at is not null and u.deleted_at is null
$$;

create function public.admin_order_phone(o public.orders)
returns text language sql stable security invoker set search_path = '' as $$
  select coalesce(private.dz_mobile(o.customer_whatsapp),
    private.order_contact_phone(o.customer_user_id))
$$;

create function private.phone_account_hint(p_phone text)
returns text language sql stable security definer set search_path = '' as $$
  select case when count(*) = 1 then min(u.email) end
  from auth.users u where u.email_confirmed_at is not null and u.deleted_at is null
    and u.email is not null and private.dz_mobile(u.raw_user_meta_data->>'phone') = p_phone
$$;

create function public.admin_phone_account_hint(p_phone text)
returns text language sql stable security invoker set search_path = '' as $$
  select private.phone_account_hint(p_phone)
$$;

-- Check the confirmed email at creation time, even for a prefilled account.
-- Never route access to a deleted user, or select between ambiguous matches.
create function private.phone_order_owner(p_email text)
returns uuid language sql stable security definer set search_path = '' as $$
  select (array_agg(u.id))[1] from auth.users u
    where lower(btrim(u.email)) = lower(btrim(p_email))
      and u.email_confirmed_at is not null and u.deleted_at is null
    having count(*) = 1
$$;

create function public.create_admin_phone_order(
  p_admin uuid, p_order_id text, p_phone text, p_email text, p_amount numeric, p_item jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_owner uuid;
begin
  if p_admin is null or p_phone is null or p_phone is distinct from private.dz_mobile(p_phone)
    or p_email is null or p_amount is null or p_amount <= 0 or nullif(p_item->>'name','') is null then
    return jsonb_build_object('result','invalid');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('admin-phone:' || p_phone, 0));
  v_owner := private.phone_order_owner(p_email);
  if v_owner is null then
    return jsonb_build_object('result','account_required');
  end if;
  if exists (
    select 1 from public.orders o where o.status = 'pending' and o.payment_status = 'unpaid'
      and public.admin_order_phone(o) = p_phone
      and o.customer_user_id = v_owner
      and o.items @> jsonb_build_array(jsonb_build_object('name',p_item->>'name'))
  ) then
    return jsonb_build_object('result','duplicate');
  end if;

  insert into public.orders(order_id, customer_user_id, assigned_email, customer_whatsapp, amount, subtotal_amount,
      discount_amount, items, status, payment_status, marketing_consent)
    values(p_order_id, v_owner, p_email, p_phone, p_amount, p_amount, 0, jsonb_build_array(p_item),
      'pending', 'unpaid', false);
  insert into public.audit_logs(actor_user_id, action, target_type, target_id, details)
    values(p_admin, 'admin_phone_order_create', 'order', p_order_id,
           jsonb_build_object('amount',p_amount,'offer',p_item->>'name'));
  return jsonb_build_object('result','created','order_id',p_order_id);
end;
$$;

revoke all on function private.dz_mobile(text), private.order_contact_phone(uuid),
  private.phone_account_hint(text), private.phone_order_owner(text), public.admin_order_phone(public.orders),
  public.admin_phone_account_hint(text), public.create_admin_phone_order(uuid,text,text,text,numeric,jsonb)
  from public, anon, authenticated;
grant execute on function private.dz_mobile(text), private.order_contact_phone(uuid),
  private.phone_account_hint(text), private.phone_order_owner(text), public.admin_order_phone(public.orders),
  public.admin_phone_account_hint(text), public.create_admin_phone_order(uuid,text,text,text,numeric,jsonb)
  to service_role;

commit;
