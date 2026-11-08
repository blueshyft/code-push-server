# Blueshyft CodePush security notes

The default server in this fork uses local Redis for service metadata and S3 for update packages. Azure storage classes remain only as upstream source; they are not used by the AWS server path.

## AWS credentials and storage

- Use the EC2 instance profile for S3; do not configure long-lived AWS keys.
- Keep S3 Block Public Access enabled. Grant CloudFront Origin Access Control `GetObject` only for `codepush/*`; keep Redis backups under a separate private `backups/` prefix.
- Scope the instance role to this bucket and the package/backup prefixes. On the shared `general` host, all local processes can retrieve the instance role's permissions.
- The CloudFront CDN uses a custom ACM certificate and a TLS 1.2 minimum. See AWS's [CloudFront viewer-certificate reference](https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_ViewerCertificate.html).

## Host and Redis

- Do not run Docker on `general`. Run the API and dashboard as separate systemd services; keep Redis bound to loopback.
- Require Redis authentication, enable AOF persistence, and use separate Redis databases/prefixes for CodePush state and dashboard sessions.
- Keep production environment files and Google service-account keys root-owned and out of the repository, Docker context, and build output.

## Authentication and operations

- The dashboard checks Google Group membership at login and on dashboard API requests. Directory API errors fail closed; members removed from the group lose dashboard access after the short membership cache expires.
- The dashboard's server-side CodePush access key is shared by its approved group. CodePush audit events therefore identify the dashboard account; CLI actions use individual credentials.
- Do not enable `DEBUG_DISABLE_AUTH` in production. Rotate expired or exposed CodePush access keys and OAuth credentials.
- The upstream CodePush repository is archived and unsupported by Microsoft; Blueshyft owns review and maintenance of this fork.
