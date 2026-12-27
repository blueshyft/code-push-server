const assert = require("node:assert/strict");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const express = require("express");
const passport = require("passport");
const Q = require("q");
const Redis = require("ioredis");
const request = require("supertest");
const yazl = require("yazl");
const { getAcquisitionRouter } = require("../bin/script/routes/acquisition");
const { getManagementRouter } = require("../bin/script/routes/management");
const { PassportAuthentication } = require("../bin/script/routes/passport-authentication");
const { RedisManager, Utilities } = require("../bin/script/redis-manager");
const { RedisS3Storage } = require("../bin/script/storage/redis-s3-storage");

const ownerToken = "owner_token_for_test_only";
const dashboardToken = "dashboard_token_for_test_only";
const ownerEmail = "owner@example.test";
const dashboardEmail = "dashboard@example.test";
const deployments = { Staging: "staging_key_for_test", Production: "production_key_for_test" };
const range = ">=3.8.0 <3.9.0";
const objects = new Map();
let server;
let suiteDir;
let redisProcess;
let queryRedis;
let redisManager;
let storage;
let auth;
let operatorAllowed = true;
let directoryUnavailable = false;
let keyPair;

before(async () => {
  suiteDir = await fs.mkdtemp(path.join(os.tmpdir(), "codepush-security-test-"));
  const socket = net.createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((err) => err ? reject(err) : resolve()));
  redisProcess = spawn("redis-server", ["--bind", "127.0.0.1", "--port", String(port), "--save", "", "--appendonly", "no", "--dir", suiteDir]);
  await new Promise((resolve, reject) => {
    redisProcess.once("error", reject);
    redisProcess.once("exit", (code) => reject(new Error(`Test Redis exited with status ${code}`)));
    redisProcess.stdout.on("data", (line) => { if (line.toString().includes("Ready to accept connections")) resolve(); });
  });

  keyPair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyFile = path.join(suiteDir, "release-signing-public.pem");
  await fs.writeFile(publicKeyFile, keyPair.publicKey.export({ type: "spki", format: "pem" }));
  Object.assign(process.env, {
    REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port), REDIS_TLS_DISABLED: "true",
    AWS_REGION: "ap-southeast-2", AWS_BUCKET_NAME: "not-used-in-tests", CDN_HOST: "https://example.test",
    GOOGLE_MANAGEMENT_MEMBERSHIP_REQUIRED: "true", DASHBOARD_ACCOUNT_EMAIL: dashboardEmail,
    OAUTH_SESSION_SIGNING_KEY: crypto.randomBytes(32).toString("hex"),
    CODEPUSH_PACKAGE_PUBLIC_KEY_FILE: publicKeyFile, REQUIRE_SIGNED_CODEPUSH_RELEASES: "true",
    ENABLE_PACKAGE_DIFFING: "false",
  });
  redisManager = new RedisManager();
  queryRedis = new Redis({ host: "127.0.0.1", port });
  storage = new RedisS3Storage();
  await storage.ready;

  storage.addBlob = (id, input) => Q((async () => {
    const chunks = [];
    for await (const chunk of input) chunks.push(chunk);
    objects.set(id, Buffer.concat(chunks));
    return id;
  })());
  storage.getBlobUrl = (id) => {
    assert.ok(objects.has(id));
    return Q(`https://example.test/codepush/${id}`);
  };
  const dashboard = await storage.addAccount({ email: dashboardEmail, name: "Dashboard", createdTime: Date.now() });
  const owner = await storage.addAccount({ email: ownerEmail, googleId: "test-google-account", name: "Operator", createdTime: Date.now() });
  for (const [id, name] of [[dashboard, dashboardToken], [owner, ownerToken]]) {
    await storage.addAccessKey(id, {
      name, friendlyName: name, createdBy: "test", createdTime: Date.now(), expires: Date.now() + 60_000,
    });
  }
  const app = await storage.addApp(dashboard, { name: "TestPOS", createdTime: Date.now() });
  await storage.addCollaborator(dashboard, app.id, ownerEmail);
  for (const [name, key] of Object.entries(deployments)) {
    const deploymentId = await storage.addDeployment(dashboard, app.id, { name, key, createdTime: Date.now() });
    await storage.commitPackage(dashboard, app.id, deploymentId, {
      appVersion: range, packageHash: "legacy", blobUrl: "https://example.test/legacy", size: 1, uploadTime: Date.now(),
    });
  }

  auth = new PassportAuthentication({ storage });
  auth._googleAllowedGroupEmail = "releasers@example.test";
  auth._googleDirectory = { members: { hasMember: async ({ memberKey }) => {
    assert.equal(memberKey, ownerEmail);
    if (directoryUnavailable) throw new Error("Directory unavailable for test");
    return { data: { isMember: operatorAllowed } };
  } } };
  server = express();
  server.use(express.json(), passport.initialize(), getAcquisitionRouter({ storage, redisManager }));
  server.use(auth.authenticate, getManagementRouter({ storage, redisManager }));
  server.use((_error, _req, res, _next) => { if (!res.headersSent) res.sendStatus(500); });
});

after(async () => {
  if (storage) await storage.dropAll();
  if (redisManager) await redisManager.close();
  if (queryRedis) await queryRedis.quit();
  if (redisProcess && redisProcess.exitCode === null) {
    const exited = once(redisProcess, "exit");
    redisProcess.kill();
    await exited;
  }
  if (suiteDir) await fs.rm(suiteDir, { recursive: true, force: true });
});

function getSignedRelease(bundle, valid = true) {
  const content = crypto.createHash("sha256").update(bundle).digest("hex");
  const contentHash = crypto.createHash("sha256").update(JSON.stringify([`CodePush/main.jsbundle:${content}`])).digest("hex");
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ claimVersion: "1.0.0", contentHash })).toString("base64url");
  const input = `${header}.${claims}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(input), keyPair.privateKey).toString("base64url");
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from(valid ? bundle : "different bundle content"), "CodePush/main.jsbundle");
  zip.addBuffer(Buffer.from(`${input}.${signature}`), "CodePush/.codepushrelease");
  const chunks = [];
  zip.outputStream.on("data", (chunk) => chunks.push(chunk));
  zip.end();
  return once(zip.outputStream, "end").then(() => Buffer.concat(chunks));
}

const bearer = (token) => `Bearer ${token}`;
const deploymentPath = (name) => `/apps/TestPOS/deployments/${name}`;

test("operator bearer authorization follows current Google membership and fails closed", async () => {
  const app = request(server);
  await app.get("/apps").set("Authorization", bearer(ownerToken)).expect(200);
  operatorAllowed = false;
  auth._googleGroupMembershipCache.clear();
  await app.get("/apps").set("Authorization", bearer(ownerToken)).expect(401);
  operatorAllowed = true;
  auth._googleGroupMembershipCache.clear();
  directoryUnavailable = true;
  await app.get("/apps").set("Authorization", bearer(ownerToken)).expect(500);
  directoryUnavailable = false;
  await app.get("/apps").set("Authorization", bearer(ownerToken)).expect(200);
  await app.get("/apps").query({ access_token: ownerToken }).expect(401);
});

test("dashboard can use its required routes and cannot administer API credentials", async () => {
  const app = request(server);
  const header = bearer(dashboardToken);
  await app.get("/apps").set("Authorization", header).expect(200);
  await app.get("/apps/TestPOS/deployments").set("Authorization", header).expect(200);
  await app.get(deploymentPath("Staging") + "/history").set("Authorization", header).expect(200);
  await app.get(deploymentPath("Staging") + "/metrics").set("Authorization", header).expect(200);
  await app.get("/accessKeys").set("Authorization", header).expect(403);
  await app.post("/accessKeys").set("Authorization", header).send({ friendlyName: "new" }).expect(403);
  await app.patch(deploymentPath("Staging") + "/release").set("Authorization", header).send({ packageInfo: { description: "Updated" } }).expect(200);
});

test("known releases record telemetry, unknown labels do not, and acquisition aliases share bounded cache", async () => {
  const app = request(server);
  await app.post("/reportStatus/download").send({ deploymentKey: deployments.Staging, label: "v1" }).expect(200);
  await app.post("/v0.1/public/codepush/report_status/download").send({ deployment_key: deployments.Staging, label: "v1" }).expect(200);
  await app.post("/reportStatus/download").send({ deploymentKey: deployments.Staging, label: "v999" }).expect(404);
  await app.post("/reportStatus/deploy").send({ deploymentKey: deployments.Staging, appVersion: "3.8.0", label: "v1",
    status: "DeploymentSucceeded", clientUniqueId: "test device" }).expect(200);
  const key = Utilities.getDeploymentKeyLabelsHash(deployments.Staging);
  await queryRedis.select(1);
  assert.equal(await queryRedis.hget(key, "v1:Downloaded"), "2");
  assert.equal(await queryRedis.hget(key, "v999:Downloaded"), null);
  assert.ok(await queryRedis.ttl(key) > 0);
  await queryRedis.select(0);
  await app.get("/updateCheck").query({ deploymentKey: deployments.Staging, appVersion: "3.8.0", clientUniqueId: "one" }).expect(200);
  await app.get("/v0.1/public/codepush/update_check").query({
    deployment_key: deployments.Staging, app_version: "3.8.0", client_unique_id: "two",
  }).expect(200);
  const responseKey = Utilities.getDeploymentKeyHash(deployments.Staging);
  await redisManager.getCachedResponse(responseKey, JSON.stringify(["3.8.0", "", false, ""]));
  assert.equal(await queryRedis.hlen(responseKey), 1);
  await Promise.all(Array.from({ length: 300 }, (_, i) =>
    redisManager.setCachedResponse(responseKey, `different-test-variant-${i}`, { statusCode: 200, body: {} })));
  assert.equal(await queryRedis.hlen(responseKey), 256);
});

test("concurrent signed uploads publish the corresponding file and strict policy blocks invalid and older unsigned artifacts", async () => {
  const app = request(server);
  const upload = (name, data) => app.post(deploymentPath(name) + "/release")
    .set("Authorization", bearer(ownerToken))
    .field("packageInfo", JSON.stringify({ appVersion: range }))
    .attach("package", data, "release.zip");
  const left = await getSignedRelease("Staging bundle");
  const right = await getSignedRelease("Production bundle");
  const results = await Promise.all([upload("Staging", left).expect(201), upload("Production", right).expect(201)]);
  const packageUrls = results.map((response) => response.body.package.blobUrl);
  const objectId = (url) => url.split("/").at(-1);
  assert.deepEqual(objects.get(objectId(packageUrls[0])), left);
  assert.deepEqual(objects.get(objectId(packageUrls[1])), right);
  const before = objects.size;
  await upload("Staging", await getSignedRelease("Signed content", false)).expect(400);
  await upload("Staging", Buffer.from("unsigned release")).expect(400);
  assert.equal(objects.size, before);
  await app.post(deploymentPath("Staging") + "/rollback/v1").set("Authorization", bearer(ownerToken)).expect(400);
  await app.post(deploymentPath("Staging") + "/promote/Production")
    .set("Authorization", bearer(ownerToken)).send({ packageInfo: { label: "v1" } }).expect(400);
});

test("release accepts a deflated bundle spanning multiple ZIP read buffers", async () => {
  // Small fixtures never exposed the stream stall seen with multi-megabyte Metro bundles.
  const bundle = crypto.randomBytes(2 * 1024 * 1024).toString("base64");
  const archive = await getSignedRelease(bundle);
  assert.ok(archive.length > 1024 * 1024 && archive.length < bundle.length);
  const response = await request(server).post(deploymentPath("Staging") + "/release")
    .set("Authorization", bearer(ownerToken))
    .field("packageInfo", JSON.stringify({ appVersion: range }))
    .attach("package", archive, "release.zip")
    .timeout({ deadline: 10000 })
    .expect(201);
  const published = response.body.package;
  assert.deepEqual(objects.get(published.blobUrl.split("/").at(-1)), archive);
  const { body } = await request(server).get("/updateCheck")
    .query({ deploymentKey: deployments.Staging, appVersion: "3.8.0" }).expect(200);
  assert.equal(body.updateInfo.packageHash, published.packageHash);
  assert.equal(body.updateInfo.label, published.label);
});
