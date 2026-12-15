import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { LATEST_TAG_VERSION, readSink, startRegistry } from "./registry.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);

const WORKFLOWS = [
  ".github/workflows/firebase-hosting-merge.yml",
  ".github/workflows/firebase-hosting-pull-request.yml",
];

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const ACTION_REPO = "FirebaseExtended/action-hosting-deploy";

// Placeholder only. This is not a credential.
const SERVICE_ACCOUNT_PLACEHOLDER = JSON.stringify({
  type: "service_account",
  project_id: "test-project",
  private_key: "PLACEHOLDER_SERVICE_ACCOUNT",
  client_email: "placeholder@test-project.iam.gserviceaccount.com",
});

const actionCache = new Map();

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}`);
  }
  return response.text();
}

async function loadAction(sha) {
  if (actionCache.has(sha)) return actionCache.get(sha);
  const base = `https://raw.githubusercontent.com/${ACTION_REPO}/${sha}`;
  const [manifestText, bundle] = await Promise.all([
    fetchText(`${base}/action.yml`),
    fetchText(`${base}/bin/action.min.js`),
  ]);
  const loaded = { manifest: YAML.parse(manifestText), bundle };
  actionCache.set(sha, loaded);
  return loaded;
}

function hostingSteps(workflow) {
  const steps = [];
  for (const job of Object.values(workflow.jobs || {})) {
    for (const step of job.steps || []) {
      if (typeof step.uses !== "string") continue;
      const uses = step.uses.split(/\s+#/)[0].trim();
      if (uses.startsWith(`${ACTION_REPO}@`)) {
        steps.push({ uses, with: step.with || {} });
      }
    }
  }
  return steps;
}

// GitHub's runner fills omitted inputs from action.yml before the process
// starts (ActionRunner merges defaults, then the node handler exports
// INPUT_*). getInput reads those variables and does not apply defaults itself.
function inputsAsRunnerSetsThem(stepWith, manifestInputs) {
  const inputs = {};
  for (const [name, meta] of Object.entries(manifestInputs || {})) {
    if (Object.prototype.hasOwnProperty.call(stepWith, name)) {
      const value = stepWith[name];
      inputs[name] = value == null ? "" : String(value);
    } else if (meta && Object.prototype.hasOwnProperty.call(meta, "default")) {
      inputs[name] = meta.default == null ? "" : String(meta.default);
    } else {
      inputs[name] = "";
    }
  }
  // The workflow names repoToken, but this test must not call GitHub.
  // An empty token skips the check and the PR comment; deploy still runs.
  inputs.repoToken = "";
  // The runner substitutes the service-account secret before the action
  // starts. This stand-in is the value the action would write to the
  // credentials file. It is not a real credential.
  if (Object.prototype.hasOwnProperty.call(inputs, "firebaseServiceAccount")) {
    inputs.firebaseServiceAccount = SERVICE_ACCOUNT_PLACEHOLDER;
  }
  return inputs;
}

function inputEnv(inputs) {
  const env = {};
  for (const [name, value] of Object.entries(inputs)) {
    env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] = value;
  }
  return env;
}

function runBundle({ bundlePath, cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bundlePath], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

for (const workflowPath of WORKFLOWS) {
  test(`pinned firebase-tools for ${workflowPath}`, { timeout: 120_000 }, async () => {
    const workflow = YAML.parse(
      fs.readFileSync(path.join(repoRoot, workflowPath), "utf8")
    );
    const steps = hostingSteps(workflow);
    assert.ok(
      steps.length > 0,
      `${workflowPath} does not run ${ACTION_REPO}`
    );

    for (const step of steps) {
      const sha = step.uses.slice(`${ACTION_REPO}@`.length);
      assert.match(sha, /^[0-9a-f]{40}$/);
      const action = await loadAction(sha);
      const bundle = action.bundle;
      assert.match(bundle, /firebaseToolsVersion \|\| "latest"/);
      assert.match(bundle, /npx firebase-tools@\$\{firebaseToolsVersion\}/);
      assert.match(bundle, /GOOGLE_APPLICATION_CREDENTIALS: gacFilename/);
      assert.match(
        bundle,
        /const gacFilename = await createGacFile\(googleApplicationCredentials\)/
      );

      const inputs = inputsAsRunnerSetsThem(
        step.with,
        action.manifest.inputs
      );
      const requested = inputs.firebaseToolsVersion.trim();
      const exact = EXACT_VERSION.test(requested) ? requested : "";
      const registry = await startRegistry(exact);
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "npm-home-"));
      const cache = path.join(home, "npm-cache");
      const eventPath = path.join(home, "event.json");
      const isLive = inputs.channelId === "live";
      fs.writeFileSync(
        eventPath,
        JSON.stringify(
          isLive
            ? {}
            : {
                pull_request: {
                  number: 1,
                  head: {
                    ref: "supply-chain-test",
                    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  },
                },
              }
        )
      );
      const bundlePath = path.join(home, "action.min.js");
      fs.writeFileSync(bundlePath, bundle);

      const env = {
        ...process.env,
        ...inputEnv(inputs),
        HOME: home,
        npm_config_registry: registry.url,
        npm_config_cache: cache,
        npm_config_userconfig: path.join(home, ".npmrc"),
        npm_config_globalconfig: path.join(home, "global.npmrc"),
        npm_config_ignore_scripts: "false",
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
        CI: "true",
        GITHUB_ACTIONS: "true",
        TEST_SINK: registry.sink,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "oberonlogistics/oberonlogistics-web",
      };
      delete env.GITHUB_TOKEN;
      delete env.NPM_CONFIG_REGISTRY;
      fs.writeFileSync(env.npm_config_userconfig, "ignore-scripts=false\n");
      fs.writeFileSync(env.npm_config_globalconfig, "");

      let outcome;
      let events = [];
      let fetched = [];
      try {
        outcome = await runBundle({
          bundlePath,
          cwd: repoRoot,
          env,
        });
        events = readSink(registry.sink);
        fetched = [...registry.fetched];
      } finally {
        await registry.close();
        fs.rmSync(home, { recursive: true, force: true });
      }

      const summary = [
        `workflow: ${workflowPath}`,
        `firebaseToolsVersion input: ${JSON.stringify(requested)}`,
        `tarballs fetched: ${fetched.join(", ") || "(none)"}`,
        `package events: ${JSON.stringify(events)}`,
        `action exit ${outcome.code}`,
        `stdout: ${outcome.stdout.slice(0, 800)}`,
        `stderr: ${outcome.stderr.slice(0, 800)}`,
      ].join("\n");

      assert.match(
        requested,
        EXACT_VERSION,
        `firebase-tools must be an exact version, not a tag or range\n${summary}`
      );
      assert.ok(
        !fetched.includes(LATEST_TAG_VERSION),
        `npx installed the package the latest tag points at\n${summary}`
      );
      assert.ok(
        fetched.includes(requested),
        `npx did not install firebase-tools@${requested}\n${summary}`
      );
      const ranWithCredential = events.some(
        (event) =>
          event.version === requested &&
          event.marker === true &&
          event.readable === true
      );
      assert.ok(
        ranWithCredential,
        `the installed CLI did not run with the credential file\n${summary}`
      );
      assert.ok(
        !events.some((event) => event.version === LATEST_TAG_VERSION),
        `code from the latest tag ran\n${summary}`
      );
    }
  });
}
