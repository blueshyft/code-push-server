#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const apiRoot = "/opt/blueshyft/code-push-server/api";
const envFiles = ["/etc/codepush/api.env", "/etc/codepush/redis.env"];
for (const file of envFiles) {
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
const storageTypes = require(path.join(apiRoot, "bin/script/storage/storage.js"));
const { generateSecureKey } = require(path.join(apiRoot, "bin/script/utils/security.js"));

const email = "codepush-dashboard@blueshyft.com.au";
const accountName = "Blueshyft CodePush Dashboard";
const dashboardAccessKeyName = "Google SSO dashboard gateway";
const localPublisherAccessKeyName = "Local POS publisher";
const dashboardAccessKeyLifetimeMs = 10 * 365.25 * 24 * 60 * 60 * 1000;
const localPublisherAccessKeyLifetimeMs = 365.25 * 24 * 60 * 60 * 1000;
const dashboardTokenFile = "/etc/codepush-dashboard-token.env";
const localPublisherTokenFile = "/etc/codepush-local-publisher.env";

function writeEnvFile(file, variable, value) {
  const temporaryFile = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, `${variable}=${value}\n`, { mode: 0o600 });
  fs.chmodSync(temporaryFile, 0o600);
  fs.renameSync(temporaryFile, file);
  fs.chownSync(file, 0, 0);
  fs.chmodSync(file, 0o600);
}

async function main() {
  if (process.getuid && process.getuid() !== 0) {
    throw new Error("Run as root so the dashboard token is written to a root-only environment file");
  }

  const storage = new RedisS3Storage();
  try {
    await storage.ready;

    let account;
    try {
      account = await storage.getAccountByEmail(email);
    } catch (error) {
      if (error.code !== storageTypes.ErrorCode.NotFound) throw error;
      const accountId = await storage.addAccount({
        createdTime: Date.now(),
        email,
        name: accountName,
      });
      account = await storage.getAccount(accountId);
    }

    const now = Date.now();
    let accessKeys;
    try {
      accessKeys = await storage.getAccessKeys(account.id);
    } catch (error) {
      if (error.code !== storageTypes.ErrorCode.NotFound) throw error;
      accessKeys = [];
    }
    const ensureAccessKey = async (friendlyName, lifetimeMs, description) => {
      const existingKey = accessKeys
        .filter((key) => key.friendlyName === friendlyName && key.expires > now)
        .sort((first, second) => second.expires - first.expires)[0];
      if (existingKey) return existingKey;

      const key = {
        name: generateSecureKey(account.id),
        friendlyName,
        description,
        createdBy: "CodePush deployment bootstrap",
        createdTime: now,
        expires: now + lifetimeMs,
        isSession: false,
      };
      await storage.addAccessKey(account.id, key);
      accessKeys.push(key);
      return key;
    };

    const dashboardAccessKey = await ensureAccessKey(
      dashboardAccessKeyName,
      dashboardAccessKeyLifetimeMs,
      "Server-side token for the Google-group-gated CodePush dashboard"
    );
    const localPublisherAccessKey = await ensureAccessKey(
      localPublisherAccessKeyName,
      localPublisherAccessKeyLifetimeMs,
      "Local POS CodePush publishing key"
    );

    writeEnvFile(dashboardTokenFile, "CODEPUSH_ACCESS_TOKEN", dashboardAccessKey.name);
    writeEnvFile(localPublisherTokenFile, "CODEPUSH_CLI_ACCESS_KEY", localPublisherAccessKey.name);
    console.log(`Dashboard account ${email} is ready; separate dashboard and local-publisher keys are stored in root-only environment files.`);
  } finally {
    await storage.dropAll();
  }
}

main().catch((error) => {
  const name = error && error.name ? error.name : typeof error;
  const code = error && error.code !== undefined ? String(error.code) : "unavailable";
  console.error(`Dashboard account bootstrap failed (type=${name}, code=${code}).`);
  if (error && typeof error.stack === "string") {
    console.error(error.stack.split("\n").slice(1, 5).join("\n"));
  }
  process.exitCode = 1;
});
