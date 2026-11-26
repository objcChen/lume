#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
state=${LUME_DATA_DIR:-/data/lume}
origin=${LUME_ORIGIN:-https://lume.objchen.cn}
bind=${LUME_BIND_ADDR:-10.77.0.2}
install -d -m 700 "$state" "$state/tls" "$state/identity-keys" "$state/identity-protection"
if [ ! -e .env ]; then
    {
        printf 'LUME_ORIGIN=%s\nLUME_BIND_ADDR=%s\nLUME_DATA_DIR=%s\nLUME_WEB_DIR=%s/web\n' "$origin" "$bind" "$state" "$state"
        for name in DOCDB_PASSWORD SMTP_PASSWORD NOTESNOOK_API_SECRET MINIO_ROOT_USER MINIO_ROOT_PASSWORD FAMILY_DB_PASSWORD; do
            printf '%s=%s\n' "$name" "$(openssl rand -hex 24)"
        done
        printf 'DISABLE_SIGNUPS=true\n'
    } > .env.tmp
    mv .env.tmp .env
fi
if [ ! -s "$state/tls/database.pem" ]; then
    openssl req -x509 -newkey rsa:3072 -nodes -days 3650 \
        -subj '/CN=Lume internal database CA' \
        -keyout "$state/tls/root.key" -out "$state/tls/root.pem"
    openssl req -new -newkey rsa:3072 -nodes -subj '/CN=notesnook-db' \
        -keyout "$state/tls/database.key" -out "$state/tls/database.csr"
    printf '%s\n' 'subjectAltName=DNS:notesnook-db' 'extendedKeyUsage=serverAuth' > "$state/tls/database.ext"
    openssl x509 -req -days 825 -in "$state/tls/database.csr" \
        -CA "$state/tls/root.pem" -CAkey "$state/tls/root.key" -CAcreateserial \
        -extfile "$state/tls/database.ext" -out "$state/tls/database.pem"
    chmod 444 "$state/tls/database.pem" "$state/tls/database.key"
fi
cat /etc/ssl/certs/ca-certificates.crt "$state/tls/root.pem" > "$state/tls/ca-bundle.pem"
chmod 444 "$state/tls/ca-bundle.pem"
