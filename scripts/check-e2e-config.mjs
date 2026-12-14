// Decides whether the payment E2E tests can run in GitHub Actions, and says so
// where a reader will see it.
//
// The payment E2E tests need an isolated, configured test environment. When a
// setting is missing they cannot run: this script then reports
// « E2E paiement non exécuté » in the job summary and as a warning, and sets
// enabled=false so that the E2E job shows as skipped instead of passed. When
// the run asks for the E2E tests (REQUIRE_E2E=true), a missing setting fails.
//
// Only setting names are ever printed, never their values.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const REQUIRED_SETTINGS = [
  "API_BASE",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "WEBHOOK_SECRET",
  "TEST_EMAIL",
  "TEST_PASSWORD",
];

export function checkE2eConfig(env) {
  const missing = REQUIRED_SETTINGS.filter(name => !String(env[name] ?? "").trim());
  const required = env.REQUIRE_E2E === "true";
  if (!missing.length) {
    return {
      enabled: true,
      exitCode: 0,
      annotation: "",
      summary: "### E2E paiement : environnement de test configuré\nLes tests de paiement de bout en bout s’exécutent dans le job « E2E paiement ».\n",
    };
  }
  const summary = [
    "### E2E paiement non exécuté",
    "L’environnement de test isolé est incomplet : aucun test de paiement de bout en bout n’a tourné dans cette exécution.",
    "Le job « E2E paiement » apparaît comme ignoré, pas comme réussi.",
    "",
    `Réglages manquants : ${missing.join(", ")}`,
    "",
  ].join("\n");
  return required
    ? { enabled: false, exitCode: 1, summary, annotation: "::error title=E2E paiement non exécuté::L’environnement de test de paiement exigé est incomplet." }
    : { enabled: false, exitCode: 0, summary, annotation: "::warning title=E2E paiement non exécuté::Les tests de paiement de bout en bout n’ont pas tourné : environnement de test incomplet." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkE2eConfig(process.env);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `enabled=${result.enabled}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary);
  if (result.annotation) console.log(result.annotation);
  console.log(result.enabled ? "E2E paiement : configuration complète." : "E2E paiement non exécuté.");
  process.exitCode = result.exitCode;
}
