# CodePush API deployment on `general`

This fork runs beside the existing services on `general.ec2.live.blueshyft.com.au`. It is a single API process because the current Redis/S3 adapter keeps its metadata snapshot in one Redis state key.

## Runtime

- Do not use Docker on `general`. Install and run the Node.js service directly on the host under systemd. This EC2 image keeps Node under `/opt/node-v24.22.1/bin`, which the unit adds to its PATH.
- Install the repository under `/opt/blueshyft/code-push-server` and build `api` with Node 24 and npm: `cd api && npm ci && npm run build`.
- Run `deploy/codepush-api.service` as a dedicated non-login `codepush-server` user, bound to loopback on port 3000.
- Install the root-owned `/etc/codepush/redis.env` as the second systemd environment file. It supplies local Redis DB 0 and its password; the dashboard uses DB 1.
- Create `/etc/codepush/api.env` mode `0600` with `CODE_PUSH_SERVER_URL`, `BASE_URL=/`, `AWS_BUCKET_NAME`, `AWS_REGION`, `CDN_HOST`, `CORS_ORIGIN`, `REDIS_TLS_DISABLED=true`, and any configured CLI OAuth provider values. Do not put static AWS keys in this file; the EC2 role provides S3 access.
- Run `sudo node deploy/bootstrap-dashboard-account.cjs` once the API is installed. It idempotently creates the dedicated `codepush-dashboard@blueshyft.com.au` API account, a 10-year dashboard key, and a separate one-year local-publisher key. The keys are written separately to root-only `/etc/codepush-dashboard-token.env` and `/etc/codepush-local-publisher.env`.
- Run `sudo node deploy/bootstrap-pos-app.cjs` to idempotently create the `BlueshyftPOS` app with Staging, Preflight, and Production deployments. The deployment keys are written to root-only `/etc/codepush-deployment-keys.env`; map Development to Staging in the iOS plists.
- Install `nginx-codepush-api.site.conf` into Nginx after the combined API/admin Let's Encrypt certificate exists. The API hostname serves native CodePush clients and the CLI; the dashboard has its own Google-SSO hostname.

## AWS storage

The private bucket is `blueshyft-codepush-updates-136867426953-ap-southeast-2`. Package objects use the `codepush/` prefix and CloudFront serves them at `https://codepush-assets.blueshyft.com.au`. Redis backups use the `backups/redis/` prefix and are written by the host's Redis backup timer.

The instance role is attached to the shared `general` EC2 host and is available to all local processes. Its S3 policy is restricted to this bucket's package and backup prefixes.

## POS app bootstrap

The AWS server starts with empty Redis state. Register a new `BlueshyftPOS` iOS CodePush app and create `Staging`, `Preflight`, and `Production` deployments. Configure the local `code-push-standalone` CLI to publish to this API. Keep the existing Azure service and its releases unchanged while old binaries remain in the fleet.
