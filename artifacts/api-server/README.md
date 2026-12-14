# Aura Stream API

## Tests

[![Tests](https://github.com/vompiroman/aura-giftcards-api/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/vompiroman/aura-giftcards-api/actions/workflows/tests.yml)

Le projet possède deux niveaux de tests complémentaires :

| Suite | Ce qu'elle couvre | Réseau / base réelle | Secrets requis |
|---|---|---|---|
| **Intégration** | Handlers Express isolés (`/create-order`, `/webhook`) avec Supabase et `notifyAdmin` mockés | Non | Aucun |
| **E2E** | Chaîne de paiement complète jusqu'à PostgreSQL (login → commande → facture → webhook) | Oui (staging) | Oui |

### Lancer les tests d'intégration (rapides, sans configuration)

Aucun secret ni base de données n'est nécessaire : tout est mocké.

```bash
npm ci
npm run test:integration
```

### Lancer les tests E2E en local

Les tests E2E s'exécutent contre une **base Supabase de staging dédiée** (jamais la production : ils écrivent, assignent de l'inventaire et suppriment des commandes de test).

1. Copie le fichier d'exemple et remplis-le avec tes valeurs de **staging** :

   ```bash
   cp .env.test.example .env.test
   ```

2. Renseigne les variables dans `.env.test` :

   | Variable | Description |
   |---|---|
   | `API_BASE` | URL de l'API à tester (ex. `http://localhost:3000`) |
   | `SUPABASE_URL` | URL du projet Supabase de **staging** |
   | `SUPABASE_ANON_KEY` | Clé anonyme (login de l'utilisateur de test) |
   | `SUPABASE_SERVICE_ROLE_KEY` | Clé `service_role` de **staging uniquement** (assertions + nettoyage) |
   | `WEBHOOK_SECRET` | Même valeur que `SLICKPAY_WEBHOOK_SECRET` côté serveur |
   | `TEST_EMAIL` / `TEST_PASSWORD` | Compte de test **non-admin** |
   | `ITEM_NAME` / `ITEM_SERVICE` | Article et service de test (ex. `Netflix 1 mois` / `Netflix`) |

3. Lance la suite :

   ```bash
   npm run test:e2e
   ```

> ⚠️ **Sécurité** : `.env.test` est ignoré par Git (voir `.gitignore`) et ne doit **jamais** être commité. La clé `service_role` contourne la RLS — ne l'utilise que sur une base de staging, jamais en production.

### Lancer les deux suites d'affilée

```bash
npm run test:all
```

## Configuration SlickPay

La création d'une facture utilise `SLICKPAY_PUBLIC_KEY`, `SLICKPAY_WEBHOOK_URL`,
`WEBHOOK_SECRET` et `FRONTEND_URL`. Configure aussi `SLICKPAY_ACCOUNT_UUID` avec
l'UUID du compte bénéficiaire SlickPay. Ce dernier est indispensable lorsqu'aucun
compte bénéficiaire par défaut n'est défini dans SlickPay.

## Mesure du parcours d’achat

Le rapport agrégé s’affiche dans **Administration → Vue d’ensemble**. La [cartographie des étapes et les résultats de l’audit](./docs/checkout-measurement.md) précisent les données mesurées.

## IP des visiteurs et limites de débit

Derrière Render, `req.ip` désigne l'un des quelques relais d'entrée de Render, pas le visiteur. Tous les visiteurs partagent donc les mêmes compteurs de limite. Le site appelle l'API via la réécriture Vercel `www.aura-stream.com/api/*`. Le middleware Vercel du frontend (`middleware.js`) y lit l'IP du visiteur avec `ipAddress()` de `@vercel/functions`, puis pose ensemble `x-aura-client-ip` et `x-aura-proxy-secret`. Il remplace tous les en-têtes de la requête, si bien qu'un visiteur ne peut fournir ni l'un ni l'autre.

L'API ne croit `x-aura-client-ip`, une adresse unique, que si `x-aura-proxy-secret` est égal à `TRUSTED_PROXY_SECRET`. Elle ne croit jamais `X-Real-IP`, `x-forwarded-for` ni `x-vercel-forwarded-for` : le 29 novembre 2026, un `x-vercel-forwarded-for` forgé à travers la préversion Vercel arrivait tel quel environ une fois sur deux. Elle remplace alors `req.ip` par l'IP du visiteur pour tous les limiteurs, puis retire le secret de la requête.

Les journaux Render indiquent la cause quand l'IP du visiteur n'est pas retenue (champ `visitorIp.reason`, au plus une ligne par cause toutes les 10 minutes) : `secret_mismatch`, `secret_absent`, `secret_not_configured`, `visitor_ip_missing`, ou `visitor_ip_trusted` quand tout fonctionne. Ni le secret ni les adresses n'y figurent.

| Variable | Description |
|---|---|
| `TRUSTED_PROXY_SECRET` | Secret partagé avec Vercel, d'au moins 32 caractères (sur Render). Absent ou trop court : comportement inchangé. |

Côté Vercel, la même valeur doit être définie dans la variable `AURA_PROXY_SECRET`, que lit le middleware. Les appels directs à Render (webhook SlickPay, tâches planifiées) gardent la clé du relais.

## Première activation de la clé dédiée aux sessions

Déploie d’abord la version de l’API qui sait lire les sessions avec les deux clés. Une fois ce déploiement actif, ajoute `SESSION_ENCRYPTION_KEY` dans Render avec un secret aléatoire de 32 octets ou plus, encodé en texte. Conserve la clé utilisée jusque-là. Les sessions existantes sont rechiffrées avec la nouvelle clé lors de leur prochain renouvellement, et les liens de récupération déjà envoyés gardent leur date d’expiration.

Après activation, tout retour à une version précédente doit conserver une version compatible avec les deux clés et la même configuration. Les sessions créées ou renouvelées depuis l’activation utilisent déjà la clé dédiée.

## Alertes de stock

Le workflow `stock-alerts.yml` appelle chaque jour la route protégée `/api/cron/stock-alerts`. Seuls les profils Netflix sont stockés et surveillés. Configure les secrets GitHub `PRODUCTION_API_ORIGIN` et `CRON_SECRET`, ainsi que `DISCORD_ADMIN_WEBHOOK_URL` et `LOW_STOCK_THRESHOLD` sur le serveur.

## E-mails transactionnels et factures

Après le passage d'une commande à `paid`, le serveur envoie un e-mail de confirmation dédupliqué avec une facture PDF jointe. Les anciennes commandes déjà payées ne sont pas renvoyées. Configure les variables suivantes sur Render :

| Variable | Description |
|---|---|
| `RESEND_API_KEY` | Clé API Resend du domaine vérifié (secret, optionnelle si SMTP est configuré) |
| `SMTP_HOST` | Serveur SMTP, par exemple `smtp.hostinger.com` |
| `SMTP_PORT` | `465` pour SSL ou `587` pour STARTTLS |
| `SMTP_USER` | Adresse complète de la boîte mail professionnelle |
| `SMTP_PASSWORD` | Mot de passe de la boîte mail (secret). Les anciens secrets `IMAP_ADMIN_PASS` et `OUTLOOK_PASSWORD` restent acceptés comme alias de migration. |
| `TRANSACTIONAL_FROM_EMAIL` | Adresse professionnelle expéditrice, par exemple `admin@aura-stream.com` |
| `TRANSACTIONAL_FROM_NAME` | Nom affiché, par défaut `Aura Stream` |
| `TRANSACTIONAL_REPLY_TO` | Adresse professionnelle qui reçoit les réponses (optionnelle) |

Resend est prioritaire lorsqu'une clé est présente ; sinon le serveur utilise SMTP. Le même transport envoie les confirmations d'achat et les liens de récupération générés côté serveur par Supabase Admin. Les identifiants d'activation Spotify/Crunchyroll ne sont jamais inclus dans l'e-mail ni dans la facture.

Le modèle `supabase/templates/recovery.html` reste versionné comme solution de repli si l'envoi est un jour redirigé vers le SMTP natif de Supabase.

## Codes OTP Netflix et activations manuelles

Les adresses `aurastreamXX@aura-stream.com` sont traitées comme des sous-adresses de la boîte centrale Hostinger. Le stock Netflix ne contient donc que l'adresse concernée, le profil et le PIN. Configure sur Render :

| Variable | Description |
|---|---|
| `IMAP_ADMIN_HOST` | Serveur IMAP central, normalement `imap.hostinger.com` |
| `IMAP_ADMIN_PORT` | Port TLS, obligatoirement `993` |
| `IMAP_ADMIN_USER` | Adresse complète de la boîte centrale qui reçoit les messages des sous-adresses |
| `IMAP_ADMIN_PASS` | Mot de passe secret de cette boîte centrale |
| `DISCORD_WEBHOOK_URL` | Webhook privé qui reçoit les identifiants Spotify/Crunchyroll à activer |

Le workflow `operations-cron.yml` retente toutes les cinq minutes les notifications d'activation qui n'ont pas été confirmées par Discord. Un lancement manuel du workflow vérifie également la connexion IMAP centrale et envoie un message de test sans données client réelles dans le canal opérationnel.
