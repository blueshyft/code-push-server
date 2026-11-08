# Environment

The Blueshyft fork's default server uses `RedisS3Storage`: Redis stores CodePush accounts, apps, deployments, release history, and access-key metadata; S3 stores update packages and manifests. Azure storage settings are not used by this default server.

## Required storage settings

- `AWS_BUCKET_NAME`: dedicated private package bucket.
- `AWS_REGION`: bucket region (`ap-southeast-2` for Blueshyft).
- `CDN_HOST`: HTTPS CloudFront origin for package downloads, with no path or trailing slash.
- `REDIS_HOST`, `REDIS_PORT`, `REDIS_DB`: Redis endpoint and logical database. On `general`, use `127.0.0.1`, port `6379`, database `0`.
- `REDIS_KEY`: Redis password. The service on `general` reads it from `/etc/codepush/redis.env`.
- `USE_REDIS_AUTH=true`: also authenticate the Redis cache/metrics client.

In production on EC2, the AWS SDK uses the instance profile attached to `general`. Do not configure static AWS access-key environment variables. The role is limited to the CodePush bucket's `codepush/` and `backups/` prefixes.

## Server and CLI authentication

- `CODE_PUSH_SERVER_URL`: public API origin, `https://codepush.blueshyft.com.au`.
- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, or `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`: backend OAuth provider configuration used by the standalone CLI's account registration/login flows.
- `CORS_ORIGIN`: dashboard origin (`https://codepush-admin.blueshyft.com.au`). The dashboard's Google OAuth/group authentication is implemented in the separate `code-push-frontend` service.

## Optional settings

- `HTTPS`: enable the backend's built-in HTTPS listener for local deployments. Production terminates TLS in Nginx.
- `LOGGING`: enable request logs. Keep disabled in production unless actively diagnosing an issue.
- `DEBUG_DISABLE_AUTH`: local development only; never enable in production.
- `DEBUG_USER_ID`: local development helper when debug authentication is enabled.
- `DISABLE_ACQUISITION`, `DISABLE_MANAGEMENT`, `ENABLE_ACCOUNT_REGISTRATION`, `UPLOAD_SIZE_LIMIT_MB`, and `ENABLE_PACKAGE_DIFFING`: adjust API behavior.

The complete sample is [`api/.env.example`](./.env.example). Keep production secrets in root-owned environment files, not in the repository or Docker image.
