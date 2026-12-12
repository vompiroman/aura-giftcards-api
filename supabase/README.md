# Schéma Supabase

Projet de production : `doolnrhcoqmvebvudnwh` (« Aura Stream »).

## `migrations/`

Chaque fichier porte le numéro de version enregistré dans `supabase_migrations.schema_migrations` en production, pour que `supabase migration list` compare correctement le dépôt et la base. Les nouvelles modifications de schéma vont ici, sous la forme `AAAAMMJJHHMMSS_nom.sql`.

État vérifié le 30 novembre 2026 : **l'historique de production et ce dossier contiennent exactement les mêmes 32 versions.**

Le 12 décembre 2026, trois migrations ont été appliquées par l'historique Supabase (`20261212124300`, `20261212124327`, `20261212125533`) : les deux côtés comptent désormais 35 versions.

- **26 migrations ont été exécutées par l'historique Supabase.**
  - 16 fichiers sont identiques au SQL exécuté.
  - 8 en diffèrent uniquement par des commentaires ou par `begin;` / `commit;`.
  - 2 contiennent une version plus récente de leurs fonctions que celle enregistrée en production : `20260824110902_atomic_slickpay_observations` et `20260926142843_manual_inventory_assignment`. Ces fonctions ont été réappliquées à la main avec le contenu du dépôt : les fonctions en service ont la même empreinte que les fichiers.
- **6 migrations ont été appliquées à la main**, puis enregistrées dans l'historique le 30 novembre 2026, sans être rejouées, après vérification que leurs objets existaient en production. Leur colonne `statements` est vide : leur SQL se trouve dans ce dossier.
  - `20260922143943_delete_inactive_inventory_item`
  - `20261001144000_add_snapchat_manual_activation`
  - `20261003000926_durable_web_sessions`
  - `20261114193941_partner_program`
  - `20261115154539_partner_operations`
  - `20261115162323_partner_toolkit`

Si une migration est un jour appliquée hors de l'historique, elle s'enregistre sans être exécutée avec `supabase migration repair --status applied <version>`, depuis le dépôt lié au projet.

## `manual-history/`

Scripts exécutés dans l'éditeur SQL avant le suivi des migrations. Ils documentent l'origine de certains objets et **ne doivent pas être rejoués**. Les fonctions qu'ils définissent ont depuis été remplacées, ou figurent dans `migrations/`, sauf :

- `reserve_promo_redemption` (`migration_security_ops.sql`, puis `migration_promo_payment_reservation.sql`) ;
- `get_promo_usage` (`migration_promo_usage_paid_only.sql`) ;
- `handle_user_update`, déclenché à la création d'un compte (`migration_audit_close.sql`).

`get_admin_promo_stats` et `get_admin_dashboard_metrics` sont définies dans `artifacts/api-server/docs/admin-promotions-dashboard.sql`.

## Ce que le dépôt ne permet pas encore

Les tables d'origine (`orders`, `inventory`, `promo_codes`, `clients`…) datent d'avant le suivi des migrations. Le dépôt ne peut donc pas reconstruire une base vide à lui seul. Les tests de transactions utilisent pour cela `scripts/fixtures/partner-schema.sql`.

Pour une base de référence complète, il faudrait générer un instantané du schéma de production (`supabase db dump --schema public`), sans aucune donnée, et l'ajouter comme migration initiale.

## `templates/`

Modèles des e-mails Supabase Auth.
