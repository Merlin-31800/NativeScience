#!/bin/sh
set -eu
root=/opt/nexus-mobile-test
ip=117.72.101.76
# Actual verified build of Dockerfile.certbot-ip; do not silently substitute latest.
image=${NEXUS_IP_CERTBOT_IMAGE:-sha256:c1fd14e00e071b77761cd531678b049b73f40707e7c3283810b2302553310bd5}
mode=${1:-renew}
case "$mode" in probe|issue|renew|dry-run) ;; *) echo 'Usage: certbot-ip.sh probe|issue|renew|dry-run' >&2; exit 2 ;; esac
install -d -m 700 "$root/letsencrypt" "$root/certbot-ip-work" "$root/certbot-ip-logs"
install -d -m 755 /var/www/nexus-mobile-test-acme/.well-known/acme-challenge
exec 9>/run/lock/nexus-mobile-ip-certbot.lock
flock -n 9 || exit 0
if [ "$mode" = issue ] || [ "$mode" = probe ]; then
    set -- certonly --webroot --webroot-path /var/www/certbot --non-interactive \
        --agree-tos --register-unsafely-without-email --cert-name "$ip" \
        --preferred-profile shortlived --ip-address "$ip"
    if [ "$mode" = probe ]; then set -- "$@" --dry-run; fi
else
    set -- renew --cert-name "$ip" --non-interactive --no-random-sleep-on-renew \
        --deploy-hook 'touch /var/lib/letsencrypt/nexus-ip-reload-required'
    if [ "$mode" = dry-run ]; then set -- "$@" --dry-run --run-deploy-hooks; fi
fi
docker run --rm \
    -v "$root/letsencrypt:/etc/letsencrypt" \
    -v "$root/certbot-ip-work:/var/lib/letsencrypt" \
    -v "$root/certbot-ip-logs:/var/log/letsencrypt" \
    -v /var/www/nexus-mobile-test-acme:/var/www/certbot \
    "$image" "$@"
if [ -f "$root/certbot-ip-work/nexus-ip-reload-required" ]; then
    nginx -t
    nginx -s reload
    rm "$root/certbot-ip-work/nexus-ip-reload-required"
fi
