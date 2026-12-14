-- Inventaire de reprise A07 : lecture seule, aucune modification d’état.
--
-- Avant la file « À nettoyer » (migration 20261212124327), annuler une
-- commande laissait ses profils Netflix attribués (is_used = true) à la
-- commande annulée ; l’administration pouvait ensuite les « Libérer »
-- directement, sans confirmer le nettoyage. Cette requête liste les profils
-- encore dans cet état. Le résultat est à valider avant toute action ; aucune
-- remise en file ni remise en stock n’est faite ici.
--
-- Limite : un profil déjà libéré avant le déploiement n’a plus de lien avec
-- la commande annulée et n’apparaît pas ici.
--
-- À exécuter dans une transaction en lecture seule :
--   begin transaction read only; \i supabase/reports/netflix-cleanup-backlog.sql rollback;
select i.id as inventory_id,
       i.account_email,
       i.profile_name,
       i.assigned_order_id as cancelled_order_id,
       o.payment_status,
       o.created_at as order_created_at,
       i.assigned_at
  from public.inventory i
  join public.orders o on o.order_id = i.assigned_order_id
 where pg_catalog.lower(pg_catalog.btrim(i.service)) = 'netflix'
   and i.is_used
   and i.cleanup_requested_at is null
   and o.status = 'cancelled'
 order by o.created_at, i.account_email, i.created_at, i.id;
