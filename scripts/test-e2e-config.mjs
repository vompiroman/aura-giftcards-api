// A13: a payment E2E run that did not happen must not read as a pass.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { REQUIRED_SETTINGS } from "./check-e2e-config.mjs";

const script = fileURLToPath(new URL("./check-e2e-config.mjs", import.meta.url));
const workflow = readFileSync(fileURLToPath(new URL("../.github/workflows/tests.yml", import.meta.url)), "utf8");
// A value that must never appear in any output.
const SECRET = "e2e-value-" + "that-must-stay-private";
const complete = Object.fromEntries(REQUIRED_SETTINGS.map(name => [name, `${SECRET}-${name}`]));

// Runs the script the way the workflow does, with GitHub's output and summary
// files, and a clean environment so the machine's own variables do not leak in.
function run(settings) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(resolve(root, "aura-e2e-config-"));
  const output = resolve(dir, "output");
  const summary = resolve(dir, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  try {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...settings,
      },
    });
    return {
      status: result.status,
      log: result.stdout + result.stderr,
      output: readFileSync(output, "utf8"),
      summary: readFileSync(summary, "utf8"),
    };
  } finally {
    const target = realpathSync(dir);
    assert(target.startsWith(root + sep) && target.slice(root.length + 1).startsWith("aura-e2e-config-"));
    rmSync(target, { recursive: true, force: true });
  }
}

test("sans environnement de test : E2E paiement non exécuté, job ignoré, pipeline non bloqué", () => {
  const result = run({});
  assert.equal(result.status, 0);
  assert.equal(result.output, "enabled=false\n");
  assert.match(result.summary, /^### E2E paiement non exécuté$/m);
  assert.match(result.summary, /apparaît comme ignoré, pas comme réussi/);
  assert.match(result.summary, new RegExp(`Réglages manquants : ${REQUIRED_SETTINGS.join(", ")}`));
  assert.match(result.log, /^::warning title=E2E paiement non exécuté::/m);
});

test("déclenchement qui exige l’E2E avec un réglage manquant : échec explicite", () => {
  const { TEST_PASSWORD, ...partial } = complete;
  const result = run({ ...partial, REQUIRE_E2E: "true" });
  assert.equal(result.status, 1);
  assert.equal(result.output, "enabled=false\n");
  assert.match(result.summary, /^### E2E paiement non exécuté$/m);
  assert.match(result.summary, /Réglages manquants : TEST_PASSWORD$/m);
  assert.match(result.log, /^::error title=E2E paiement non exécuté::/m);
});

test("un réglage vide ou fait d’espaces compte comme manquant", () => {
  const result = run({ ...complete, WEBHOOK_SECRET: "   ", TEST_EMAIL: "" });
  assert.equal(result.status, 0);
  assert.equal(result.output, "enabled=false\n");
  assert.match(result.summary, /Réglages manquants : WEBHOOK_SECRET, TEST_EMAIL$/m);
});

test("environnement complet : l’E2E tourne, sans avertissement", () => {
  for (const requireE2e of ["true", "false"]) {
    const result = run({ ...complete, REQUIRE_E2E: requireE2e });
    assert.equal(result.status, 0);
    assert.equal(result.output, "enabled=true\n");
    assert.doesNotMatch(result.summary, /non exécuté/);
    assert.doesNotMatch(result.log, /::(warning|error)/);
  }
});

test("seuls les noms des réglages sont écrits, jamais leurs valeurs", () => {
  const { API_BASE, ...partial } = complete;
  for (const settings of [complete, partial, { ...partial, REQUIRE_E2E: "true" }]) {
    const result = run(settings);
    for (const text of [result.log, result.output, result.summary]) assert(!text.includes(SECRET));
  }
});

// The job blocks of the workflow, by job id.
function job(id) {
  const match = workflow.match(new RegExp(`^  ${id}:\\n((?:    .*\\n|\\s*\\n)*)`, "m"));
  assert(match, `job ${id} in tests.yml`);
  return match[1];
}

test("le workflow n’exécute le job E2E que si la configuration est complète", () => {
  const config = job("e2e-config");
  assert.match(config, /run: node scripts\/check-e2e-config\.mjs/);
  assert.match(config, /enabled: \$\{\{ steps\.check\.outputs\.enabled \}\}/);
  assert.match(config, /REQUIRE_E2E: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.require_e2e \}\}/);
  for (const name of REQUIRED_SETTINGS) assert.match(config, new RegExp(`${name}: \\$\\{\\{ secrets\\.E2E_${name} \\}\\}`));

  const e2e = job("e2e");
  assert.match(e2e, /needs: \[integration, e2e-config\]/);
  assert.match(e2e, /^    if: needs\.e2e-config\.outputs\.enabled == 'true'$/m);
  assert.match(e2e, /pnpm --filter @workspace\/api-server test:e2e:ci/);
  // No step of the E2E job may be skipped on its own: the whole job runs or is skipped.
  assert.doesNotMatch(e2e, /^      - if:/m);
  // These tests run in CI with the secret scanner tests.
  assert.match(job("secret-scan"), /node --test scripts\/test-secret-check\.mjs scripts\/test-e2e-config\.mjs/);
});
