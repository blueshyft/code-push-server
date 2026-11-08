#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const apiRoot = "/opt/blueshyft/code-push-server/api";
for (const file of ["/etc/codepush/api.env", "/etc/codepush/redis.env"]) {
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

const { RedisS3Storage } = require(path.join(apiRoot, "bin/script/storage/redis-s3-storage.js"));
const { generateSecureKey } = require(path.join(apiRoot, "bin/script/utils/security.js"));

const accountEmail = "codepush-dashboard@blueshyft.com.au";
const appName = "BlueshyftPOS";
const deploymentNames = ["Staging", "Preflight", "Production"];
const outputFile = "/etc/codepush-deployment-keys.env";

async function listOrEmpty(promise) {
  try {
    return await promise;
  } catch (error) {
    if (error.code === 1) return [];
    throw error;
  }
}

function writeKeys(accountId, app, deployments) {
  const byName = Object.fromEntries(deployments.map((deployment) => [deployment.name, deployment]));
  const values = [
    `CODEPUSH_APP_ID=${app.id}`,
    `CODEPUSH_APP_NAME=${appName}`,
    `CODEPUSH_STAGING_KEY=${byName.Staging.key}`,
    `CODEPUSH_PREFLIGHT_KEY=${byName.Preflight.key}`,
    `CODEPUSH_PRODUCTION_KEY=${byName.Production.key}`,
    `CODEPUSH_DEVELOPMENT_KEY=${byName.Staging.key}`,
    `CODEPUSH_ACCOUNT_ID=${accountId}`,
  ].join("\n") + "\n";
  const temporaryFile = `${outputFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, values, { mode: 0o600 });
  fs.chmodSync(temporaryFile, 0o600);
  fs.renameSync(temporaryFile, outputFile);
  fs.chownSync(outputFile, 0, 0);
  fs.chmodSync(outputFile, 0o600);
}

async function main() {
  if (process.getuid && process.getuid() !== 0) {
    throw new Error("Run as root so deployment keys are written to a root-only environment file");
  }

  const storage = new RedisS3Storage();
  try {
    await storage.ready;
    const account = await storage.getAccountByEmail(accountEmail);
    const apps = await listOrEmpty(storage.getApps(account.id));
    let app = apps.find((entry) => entry.name === appName);
    if (!app) {
      app = await storage.addApp(account.id, { name: appName, createdTime: Date.now() });
    }

    const deployments = await listOrEmpty(storage.getDeployments(account.id, app.id));
    for (const name of deploymentNames) {
      if (deployments.some((deployment) => deployment.name === name)) continue;
      await storage.addDeployment(account.id, app.id, {
        name,
        key: generateSecureKey(account.id),
        createdTime: Date.now(),
      });
    }

    const finalDeployments = await storage.getDeployments(account.id, app.id);
    writeKeys(account.id, app, finalDeployments);
    console.log(`CodePush app ${appName} is ready with Staging, Preflight, and Production deployments.`);
    console.log(`Deployment key file saved to ${outputFile} with mode 0600; key values were not printed.`);
  } finally {
    await storage.dropAll();
  }
}

main().catch((error) => {
  const name = error && error.name ? error.name : typeof error;
  const code = error && error.code !== undefined ? String(error.code) : "unavailable";
  console.error(`POS app bootstrap failed (type=${name}, code=${code}).`);
  if (error && typeof error.stack === "string") {
    console.error(error.stack.split("\n").slice(1, 5).join("\n"));
  }
  process.exitCode = 1;
});
