begin;

create index orders_guest_by_phone on public.orders(customer_whatsapp,created_at)
  where admin_phone_guest and status <> 'cancelled';

-- Editable profile data is a hint for an MFA administrator, never a grant.
-- Match dynamically, without a signup trigger or changes to auth.users.
create function private.guest_order_matches(p_phone text, p_customer uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with accounts as (
    select u.id, lower(btrim(u.email)) as email, u.created_at,
      private.dz_mobile(u.raw_user_meta_data->>'phone') as phone
    from auth.users u
    where u.deleted_at is null and u.email_confirmed_at is not null and nullif(btrim(u.email),'') is not null
  ), contacts as (
    select phone, count(*) as candidates, max(created_at) as registered,
      (array_agg(id))[1] as id, min(email) as email
    from accounts
    where phone is not null and (p_phone is null or phone=p_phone)
    group by phone
    having p_customer is null or bool_or(id=p_customer)
  ), matches as (
    select c.phone, c.candidates, c.id, c.email, array_agg(o.order_id order by o.order_id) as order_ids
    from contacts c join public.orders o on o.customer_whatsapp=c.phone
    where o.admin_phone_guest and o.status <> 'cancelled'
      and o.customer_user_id is null and o.assigned_email is null and o.partner_user_id is null
      and (o.created_at at time zone 'UTC') <= c.registered
    group by c.phone,c.candidates,c.id,c.email
  )
  select coalesce(jsonb_agg(
    case when candidates=1 then jsonb_build_object('phone',phone,'customer_user_id',id,'email',email,'order_ids',order_ids)
    else jsonb_build_object('phone',phone,'ambiguous',true) end order by phone
  ),'[]'::jsonb) from matches
$$;

create function public.admin_guest_order_matches(p_phone text, p_customer uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select private.guest_order_matches(p_phone,p_customer)
$$;

create function public.admin_link_guest_orders(p_admin uuid, p_match jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  mobile text := p_match->>'phone';
  candidate jsonb;
  recipient uuid;
  linked_ids text[];
begin
  if p_admin is null or mobile is null or mobile is distinct from private.dz_mobile(mobile) then
    return jsonb_build_object('result','invalid');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('admin-phone:' || mobile, 0));
  perform 1 from public.orders where admin_phone_guest and customer_whatsapp=mobile
    and status <> 'cancelled' order by order_id for update;

  -- Recheck the entire preview, including the exact UUID, email and order set.
  candidate := private.guest_order_matches(mobile,null)->0;
  if candidate is distinct from p_match or candidate->>'customer_user_id' is null then
    return jsonb_build_object('result','changed');
  end if;
  recipient := (candidate->>'customer_user_id')::uuid;
  with linked as (
    update public.orders set customer_user_id=recipient, assigned_email=candidate->>'email', admin_phone_guest=false
    where admin_phone_guest and customer_whatsapp=mobile and status <> 'cancelled'
      and customer_user_id is null and partner_user_id is null and assigned_email is null
      and order_id in (select jsonb_array_elements_text(candidate->'order_ids'))
    returning order_id
  ) select array_agg(order_id) into linked_ids from linked;
  if coalesce(cardinality(linked_ids),0) <> jsonb_array_length(candidate->'order_ids') then
    raise exception 'GUEST_ORDERS_CHANGED';
  end if;

  -- Keep existing assignments. The historical inventory column stores email.
  update public.inventory set assigned_user_id=candidate->>'email'
    where assigned_order_id=any(linked_ids) and is_used and assigned_user_id is null;
  insert into public.audit_logs(actor_user_id,action,target_type,target_id,details)
    select p_admin,'admin_guest_order_link','order',ref,jsonb_build_object('customer_user_id',recipient)
    from unnest(linked_ids) as ref;
  return jsonb_build_object('result','linked','count',cardinality(linked_ids));
end;
$$;

revoke all on function private.guest_order_matches(text,uuid),
  public.admin_guest_order_matches(text,uuid), public.admin_link_guest_orders(uuid,jsonb)
  from public, anon, authenticated;
grant execute on function private.guest_order_matches(text,uuid),
  public.admin_guest_order_matches(text,uuid), public.admin_link_guest_orders(uuid,jsonb)
  to service_role;

commit;
