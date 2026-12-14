-- A12 : couvre par un index les quatre clés étrangères signalées par le
-- conseiller de performance Supabase. Sans index dont la clé est la première
-- colonne, PostgreSQL parcourt toute la table enfant pour chaque contrôle de
-- clé étrangère (suppression ou mise à jour du parent, cascade) et pour les
-- lectures par ces colonnes :
-- - netflix_login_requests.order_id : annulation d’une commande, recherche
--   d’une demande de code par commande, cascade depuis orders ;
-- - netflix_login_requests.inventory_id : cascade quand un profil est supprimé ;
-- - partner_applications.reviewed_by : on delete set null depuis auth.users ;
-- - wallet_transactions.order_id : contrôle on delete restrict depuis orders.
--   L’index unique wallet_order_once (kind, order_id) ne couvre pas order_id
--   seul.
--
-- Index complets, sans prédicat, pour être reconnus par le conseiller. Les
-- tables sont petites : create index prend un verrou bref qui bloque les
-- écritures sur la table pendant la construction. if not exists permet de
-- rejouer la migration sans erreur.
create index if not exists netflix_login_requests_order_id
  on public.netflix_login_requests (order_id);
create index if not exists netflix_login_requests_inventory_id
  on public.netflix_login_requests (inventory_id);
create index if not exists partner_applications_reviewed_by
  on public.partner_applications (reviewed_by);
create index if not exists wallet_transactions_order_id
  on public.wallet_transactions (order_id);
