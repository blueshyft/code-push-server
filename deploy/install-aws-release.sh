#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root=/opt/blueshyft/code-push-server
unit=/etc/systemd/system/codepush-api.service
site=/etc/nginx/sites-available/codepush-api.conf
lock=/run/lock/codepush-api-deploy.lock
endpoint=codepush.blueshyft.com.au

test "$(id -u)" -eq 0
exec 9>"$lock"
flock -n 9

check_endpoint() {
    local attempt
    for attempt in {1..30}; do
        if curl -fsS --max-time 3 http://127.0.0.1:3000/health >/dev/null &&
            curl -fsS --max-time 3 --resolve "$endpoint:443:127.0.0.1" "https://$endpoint/health" >/dev/null; then
            return
        fi
        sleep 1
    done
    return 1
}

point_api_to() {
    local target=$1
    local link="$root/.api-link-$$"
    test -f "$target/bin/script/server.js"
    ln -s "$target" "$link"
    mv -Tf "$link" "$root/api"
}

restore() {
    local backup=$1
    local previous
    previous=$(cat "$backup/previous-api-target")
    point_api_to "$previous"
    install -o root -g root -m 0644 "$backup/codepush-api.service" "$unit"
    install -o root -g root -m 0644 "$backup/codepush-api.conf" "$site"
    nginx -t
    systemctl daemon-reload
    systemctl restart codepush-api
    systemctl reload nginx
    check_endpoint
}

if [[ ${1:-} == --rollback ]]; then
    backup=$(realpath "${2:?rollback directory required}")
    [[ $backup == "$root"/rollbacks/* ]]
    restore "$backup"
    exit
fi

artifact=$(realpath "${1:?built source directory required}")
revision=${2:?full git revision required}
[[ $revision =~ ^[0-9a-f]{40}$ ]]
[[ $(cat "$artifact/.source-revision") == "$revision" ]]
test -f "$artifact/api/bin/script/server.js"
test -f "$artifact/api/node_modules/multer/package.json"

release="$root/releases/$revision"
test ! -e "$release"
install -d -o root -g codepush-server -m 0750 "$root/releases" "$release"
install -d -o root -g root -m 0711 "$root/rollbacks"
cp -a "$artifact/api" "$artifact/deploy" "$release/"
printf '%s\n' "$revision" > "$release/.source-revision"
chown -R -h root:codepush-server "$release"
chmod -R g=rX,o= "$release"

# The key signs only the browser session cookie. It stays outside the application artifact.
session_key=/etc/codepush/oauth-session.env
if [[ ! -f $session_key ]]; then
    temp_secret=$(mktemp /etc/codepush/.oauth-session.XXXXXX)
    printf 'OAUTH_SESSION_SIGNING_KEY=%s\n' "$(openssl rand -hex 32)" > "$temp_secret"
    mv -T "$temp_secret" "$session_key"
fi
test "$(stat -c '%U:%G:%a' "$session_key")" = root:root:600

systemctl start codepush-redis-backup.service
backup=$(mktemp -d "$root/rollbacks/$(date -u +'%Y%m%dT%H%M%SZ').XXXXXX")
chmod 0710 "$backup"
chgrp codepush-server "$backup"
cp "$unit" "$backup/codepush-api.service"
cp "$site" "$backup/codepush-api.conf"
if [[ -L $root/api ]]; then
    readlink -f "$root/api" > "$backup/previous-api-target"
else
    printf '%s/api\n' "$backup" > "$backup/previous-api-target"
fi
printf 'Rollback directory %s\n' "$backup"
trap 'rc=$?; trap - ERR; echo "CodePush deployment failed, restoring previous release" >&2; restore "$backup" || echo "Automatic rollback requires attention" >&2; exit "$rc"' ERR

if [[ ! -L $root/api ]]; then
    mv "$root/api" "$backup/api"
fi
point_api_to "$release/api"
install -o root -g root -m 0644 "$release/deploy/codepush-api.service" "$unit"
install -o root -g root -m 0644 "$release/deploy/nginx-codepush-api.site.conf" "$site"
nginx -t
systemctl daemon-reload
systemctl restart codepush-api
systemctl reload nginx
check_endpoint
trap - ERR
printf 'Activated CodePush revision %s\n' "$revision"
