#!/bin/sh
# Certificate lifecycle for the isolated Nginx test deployment.
set -eu
root=/opt/nexus-mobile-test
domain=remote.soulboy.cn
image=certbot/certbot:v5.1.0@sha256:bb72eb98a32ecc5dcef8eeeb8fb6a2a8c50d4d93e2a2c3542f8cb679840c990c
mode=${1:-renew}
case "$mode" in issue|renew|dry-run) ;; *) echo 'Usage: certbot.sh issue|renew|dry-run' >&2; exit 2 ;; esac
install -d -m 700 "$root/letsencrypt" "$root/certbot-work" "$root/certbot-logs"
install -d -m 755 /var/www/nexus-mobile-test-acme/.well-known/acme-challenge
exec 9>/run/lock/nexus-mobile-test-certbot.lock
flock -n 9 || exit 0
if [ "$mode" = issue ]; then
    set -- certonly --webroot --webroot-path /var/www/certbot --non-interactive \
        --agree-tos --register-unsafely-without-email --cert-name "$domain" -d "$domain"
else
    set -- renew --cert-name "$domain" --non-interactive \
        --deploy-hook 'touch /var/lib/letsencrypt/nexus-reload-required'
    if [ "$mode" = dry-run ]; then set -- "$@" --dry-run --run-deploy-hooks; fi
fi
docker run --rm \
    -v "$root/letsencrypt:/etc/letsencrypt" \
    -v "$root/certbot-work:/var/lib/letsencrypt" \
    -v "$root/certbot-logs:/var/log/letsencrypt" \
    -v /var/www/nexus-mobile-test-acme:/var/www/certbot \
    "$image" "$@"
if [ -f "$root/certbot-work/nexus-reload-required" ]; then
    nginx -t
    nginx -s reload
    rm "$root/certbot-work/nexus-reload-required"
fi
