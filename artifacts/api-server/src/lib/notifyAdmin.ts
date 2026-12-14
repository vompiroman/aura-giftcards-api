import crypto from "crypto";
import { discordWebhookUrl } from "./discordWebhook";

// An alert key is reserved while its delivery is in flight, so that
// simultaneous callers send it once, and kept for the window only once Discord
// has accepted it. A failed delivery releases the key at once: the next call
// retries instead of being mistaken for a duplicate.
type DedupEntry = { state: "sending" | "sent"; at: number };
const recentAlerts = new Map<string, DedupEntry>();
const DEDUP_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

type AlertLevel = "critical" | "warning" | "info";

interface AlertOptions {
  level?: AlertLevel;
  orderId?: string;
  service?: string;
  email?: string;
  dedupeKey?: string;
  // false when the caller already holds a database lease that decides whether
  // the alert is due (blocked deposits): the process must not second-guess it.
  dedupe?: boolean;
}

const LEVEL_COLOR: Record<AlertLevel, number> = {
  critical: 0xe11d48, // rouge
  warning: 0xf59e0b, // orange
  info: 0x3b82f6, // bleu
};

const LEVEL_LABEL: Record<AlertLevel, string> = {
  critical: "🔴 CRITIQUE",
  warning: "🟠 ALERTE",
  info: "🔵 INFO",
};

function pruneDedup(now: number): void {
  for (const [key, entry] of recentAlerts) {
    if (now - entry.at > DEDUP_WINDOW_MS) recentAlerts.delete(key);
  }
}

function safeDiscordText(value: string, max: number): string {
  return String(value).replace(/[\r\n`*_~|<>@]/g, " ").slice(0, max);
}

export async function notifyAdmin(
  message: string,
  opts: AlertOptions = {}
): Promise<boolean> {
  const level: AlertLevel = opts.level ?? "critical";
  let dedupeKey: string | null = null;
  const release = () => {
    if (dedupeKey && recentAlerts.get(dedupeKey)?.state === "sending") recentAlerts.delete(dedupeKey);
  };

  try {
    const webhookUrl = discordWebhookUrl(process.env.DISCORD_ADMIN_WEBHOOK_URL);
    if (!webhookUrl) {
      console.error("[notifyAdmin] DISCORD_ADMIN_WEBHOOK_URL absent ou invalide.");
      return false;
    }

    if (opts.dedupe !== false) {
      const key =
        opts.dedupeKey ?? opts.orderId ?? crypto.createHash("sha1").update(message).digest("hex");
      const now = Date.now();
      pruneDedup(now);
      const previous = recentAlerts.get(key);
      if (previous && now - previous.at < DEDUP_WINDOW_MS) {
        return false;
      }
      recentAlerts.set(key, { state: "sending", at: now });
      dedupeKey = key;
    }

    const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
    if (opts.orderId) fields.push({ name: "Commande", value: safeDiscordText(opts.orderId, 120), inline: true });
    if (opts.service) fields.push({ name: "Service", value: safeDiscordText(opts.service, 120), inline: true });
    if (opts.email) fields.push({ name: "Client", value: safeDiscordText(opts.email, 254), inline: false });

    const payload = {
      content: level === "critical" ? "@here Intervention manuelle requise" : undefined,
      embeds: [
        {
          title: `${LEVEL_LABEL[level]} — Aura Stream`,
          description: safeDiscordText(message, 4000),
          color: LEVEL_COLOR[level],
          fields: fields.length ? fields : undefined,
          timestamp: new Date().toISOString(),
          footer: { text: "Aura Stream • Webhook de paiement" },
        },
      ],
      allowed_mentions: { parse: [] },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);

    let res: Response;
    try {
      res = await fetch(webhookUrl, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch {
      release();
      // Without a response, Discord may still have posted the message: the
      // retry that follows can then duplicate it, which beats losing an alert.
      // Transport errors can include the complete credential-bearing URL.
      console.error("[notifyAdmin] Pas de réponse de Discord : résultat incertain, l'alerte reste à renvoyer.");
      return false;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      release();
      console.error(`[notifyAdmin] Discord a répondu ${res.status}`);
      return false;
    }
    if (dedupeKey) recentAlerts.set(dedupeKey, { state: "sent", at: Date.now() });
    return true;
  } catch {
    release();
    console.error("[notifyAdmin] Échec d'envoi de l'alerte Discord.");
    return false;
  }
}
