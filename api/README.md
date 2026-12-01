# Blueshyft CodePush API

This Node.js service implements the standalone CodePush API and remains compatible with the React Native CodePush client. The Blueshyft deployment uses the Redis/S3 storage adapter in `script/storage/redis-s3-storage.ts`.

## Production layout

- API: `https://codepush.blueshyft.com.au`, routed by Nginx to a loopback Node service on `general`.
- Dashboard: `https://codepush-admin.blueshyft.com.au`, handled by the separate `code-push-frontend` Google SSO gateway.
- Redis: local to `general`, loopback-only, authenticated, AOF enabled. Backend state uses database 0; dashboard sessions use database 1.
- Package storage: private S3 bucket in `ap-southeast-2`; package downloads use `https://codepush-assets.blueshyft.com.au` through CloudFront.
- AWS access: the EC2 instance role grants the backend access only to CodePush package and backup prefixes. Do not set long-lived AWS access keys.

The current Azure deployment is left untouched for existing POS binaries. This AWS instance starts with a new, empty CodePush state; Azure accounts and release history are not copied.

## Configure

Copy `.env.example` to a local environment file for development. Production values are supplied through a root-owned environment file on `general`; do not commit it.

Required values include `CODE_PUSH_SERVER_URL`, `AWS_BUCKET_NAME`, `AWS_REGION`, `CDN_HOST`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_DB`, `REDIS_KEY`, and `USE_REDIS_AUTH=true`. The full variable list and requirements are in [`ENVIRONMENT.md`](./ENVIRONMENT.md).

For CLI account registration/login, configure the standalone Google OAuth client separately from the dashboard client. Google login requires a verified Blueshyft email and membership in `codepush-releasers@blueshyft.com.au`. The API checks membership through the read-only Directory service account; the dashboard's Google login and group allowlist are handled by the separate frontend gateway.

- Google: authorized origin `https://codepush.blueshyft.com.au`, callback `https://codepush.blueshyft.com.au/auth/callback/google`.
- GitHub: homepage `https://codepush.blueshyft.com.au`, callback `https://codepush.blueshyft.com.au/auth/callback/github`.
- Microsoft work accounts: `https://codepush.blueshyft.com.au/auth/callback/azure-ad`.
- Microsoft personal accounts: `https://codepush.blueshyft.com.au/auth/callback/microsoft`.

## Build and run

Requires Node.js 24 or later.

```bash
npm ci
npm run build
npm run start:env
```

In production, run the API as a separate `systemd` service bound to `127.0.0.1:3000`, behind Nginx TLS. The backend must finish restoring its Redis state before it accepts requests. Redis writes complete before management requests return; S3 keys use the `codepush/` prefix and downloads are served through CloudFront.

## Configure React Native CodePush

Point each iOS `Info.plist` entry and Android `strings.xml` value at the API origin:

```xml
<key>CodePushServerURL</key>
<string>https://codepush.blueshyft.com.au</string>
```

Each CodePush app/deployment on the new server has fresh keys. The POS IPA must include the AWS API URL and its matching deployment key.

## CLI

Use the matching `code-push-standalone` CLI to register the POS app, create deployments, publish Staging updates, promote releases, inspect history, and roll back. During the fleet transition, publish new OTA updates to AWS only; Azure remains online with its existing releases for old binaries.
