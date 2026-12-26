begin;

-- Auth metadata is for display only. Link orders by immutable account ID.
create function private.admin_customer_suggestions(p_prefix text, p_is_phone boolean)
returns jsonb language sql stable security definer set search_path = '' as $$
  with contacts as (
    select u.id, lower(btrim(u.email)) as email,
      left(coalesce(nullif(btrim(u.raw_user_meta_data->>'full_name'), ''),
        concat_ws(' ', u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'last_name')), 90) as name,
      private.dz_mobile(u.raw_user_meta_data->>'phone') as mobile
    from auth.users u
    where u.deleted_at is null and u.email_confirmed_at is not null and nullif(btrim(u.email), '') is not null
      and case when p_is_phone then p_prefix ~ '^[+]213[567][0-9]{2,8}$'
          else length(p_prefix) between 3 and 254 and starts_with(lower(btrim(u.email)), p_prefix) end
  ), matches as (
    select c.id, c.email, c.name, coalesce(
      case when not p_is_phone or starts_with(c.mobile, p_prefix) then c.mobile end,
      (select private.dz_mobile(o.customer_whatsapp) from public.orders o
        where o.customer_user_id = c.id and private.dz_mobile(o.customer_whatsapp) is not null
          and (not p_is_phone or starts_with(private.dz_mobile(o.customer_whatsapp), p_prefix))
        order by o.created_at desc, o.order_id limit 1), '') as phone
    from contacts c
  )
  select coalesce(jsonb_agg(to_jsonb(m)), '[]'::jsonb) from (
    select * from matches where not p_is_phone or phone <> ''
    order by (email = p_prefix or phone = p_prefix) desc, email, id limit 6
  ) m
$$;

create function public.admin_customer_suggestions(p_prefix text, p_is_phone boolean)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select private.admin_customer_suggestions(p_prefix, p_is_phone)
$$;

-- The existing creation function resolves the confirmed email atomically.
-- Roll back both writes if that email changed owners since selection.
create function public.create_admin_selected_order(
  p_admin uuid, p_order_id text, p_phone text, p_email text, p_amount numeric, p_item jsonb, p_owner uuid
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  result jsonb;
begin
  if p_owner is null or private.phone_order_owner(p_email) is distinct from p_owner then
    return jsonb_build_object('result','account_changed');
  end if;
  result := public.create_admin_phone_order(p_admin,p_order_id,p_phone,p_email,p_amount,p_item);
  if result->>'result' = 'created' and not exists (
    select 1 from public.orders where order_id = p_order_id and customer_user_id = p_owner
  ) then
    raise exception 'ACCOUNT_CHANGED';
  end if;
  return result;
end;
$$;

revoke all on function private.admin_customer_suggestions(text,boolean),
  public.admin_customer_suggestions(text,boolean),
  public.create_admin_selected_order(uuid,text,text,text,numeric,jsonb,uuid)
  from public, anon, authenticated;
grant execute on function private.admin_customer_suggestions(text,boolean),
  public.admin_customer_suggestions(text,boolean),
  public.create_admin_selected_order(uuid,text,text,text,numeric,jsonb,uuid)
  to service_role;

commit;
