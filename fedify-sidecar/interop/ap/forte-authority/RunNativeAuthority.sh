#!/usr/bin/env bash
# Hosted-only fixture: no real instance/account, no external runtime network.
set -euo pipefail
: "${FORTE_SOURCE_DIR:?official exact checkout required}"
: "${FORTE_FIXTURE_DIR:?fixture scripts required}"
: "${SIDECAR_DIR:?locked sidecar checkout required}"
: "${PHP_IMAGE:?pin php official image by sha256}"
: "${COMPOSER_IMAGE:?pin composer official image by sha256}"
: "${POSTGRES_IMAGE:?pin postgres official image by sha256}"
for image in "$PHP_IMAGE" "$COMPOSER_IMAGE" "$POSTGRES_IMAGE"; do
  [[ "$image" =~ @sha256:[a-f0-9]{64}$ ]] || { echo 'unqualified image pin'; exit 2; }
done
source_sha=fed0024e5e81ccdc183b2e9d2e5d5a688bc3fb98
[[ $(git -C "$FORTE_SOURCE_DIR" rev-parse HEAD) == "$source_sha" ]]
[[ -z $(git -C "$FORTE_SOURCE_DIR" status --porcelain --untracked-files=no) ]]
[[ -f "$SIDECAR_DIR/package-lock.json" && -d "$SIDECAR_DIR/node_modules" ]]
# Dedicated disposable GitHub runner only: fixed 443/name and cleanup traps.
[[ ${GITHUB_ACTIONS:-} == true && ${FORTE_MANAGED_FIXTURE:-} == disposable-confirmed ]]
work=$(mktemp -d "${RUNNER_TEMP}/forte-managed.XXXXXX")
nonce=$(basename "$work" | tr '[:upper:].' '[:lower:]-')
network="$nonce-net"; db="$nonce-db"; app="$nonce-app"; tag="$nonce-image"
verifyfile="$SIDECAR_DIR/.proof-forte-$nonce.mjs"
cleanup(){
  docker rm -fv "$app" "$db" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker image rm "$tag" >/dev/null 2>&1 || true
  rm -f "$verifyfile"
  sudo sed -i '/# forte-managed-disposable-fixture$/d' /etc/hosts || true
  rm -rf "$work"
}
trap cleanup EXIT
umask 077
! grep -q 'forte-managed.test' /etc/hosts
printf '127.0.0.1 forte-managed.test # forte-managed-disposable-fixture\n' | sudo tee -a /etc/hosts >/dev/null
openssl genrsa -out "$work/ca.key" 2048
openssl req -new -x509 -key "$work/ca.key" -days 1 -sha256 -subj '/CN=Disposable Forte fixture CA' -out "$work/ca.crt"
openssl genrsa -out "$work/peer.key" 2048
openssl req -new -key "$work/peer.key" -subj '/CN=forte-managed.test' -out "$work/peer.csr"
printf 'subjectAltName=DNS:forte-managed.test\nextendedKeyUsage=serverAuth\n' > "$work/peer.ext"
openssl x509 -req -in "$work/peer.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial -out "$work/peer.crt" -days 1 -sha256 -extfile "$work/peer.ext"
rm "$work/ca.key" "$work/peer.csr" "$work/peer.ext" "$work/ca.srl"
mkdir "$work/src"
git -C "$FORTE_SOURCE_DIR" archive "$source_sha" | tar -x -C "$work/src"
cp "$FORTE_FIXTURE_DIR/PrepareNativeAuthority.php" "$work/PrepareNativeAuthority.php"
# Build with official pinned bases, exact upstream composer.lock and native PHP extensions.
# Build-time dependency fetch is separate from runtime; no fixture credentials during build.
cat > "$work/Dockerfile" <<'DOCKER'
ARG COMPOSER_IMAGE
ARG PHP_IMAGE
FROM ${COMPOSER_IMAGE} AS composer
FROM ${PHP_IMAGE}
COPY --from=composer /usr/bin/composer /usr/local/bin/composer
RUN apt-get update && apt-get install -y --no-install-recommends \
    libpq-dev libgmp-dev libpng-dev libjpeg-dev libfreetype6-dev libzip-dev libonig-dev libicu-dev git unzip ca-certificates \
 && docker-php-ext-configure gd --with-jpeg --with-freetype \
 && docker-php-ext-install -j2 gd gmp bcmath pdo_pgsql pgsql zip mbstring intl mysqli \
 && a2enmod rewrite ssl headers \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /var/www/html
COPY --chown=www-data:www-data src/ /var/www/html/
RUN composer install --no-dev --prefer-dist --no-interaction --no-progress && composer check-platform-reqs --no-dev \
 && cp htaccess.dist .htaccess && mkdir -p store cache/smarty3 \
 && chown -R www-data:www-data store cache && chmod 700 store cache
COPY PrepareNativeAuthority.php /opt/forte-proof/PrepareNativeAuthority.php
DOCKER
cat > "$work/apache.conf" <<'APACHE'
<VirtualHost *:443>
 ServerName forte-managed.test
 DocumentRoot /var/www/html
 SSLEngine on
 SSLCertificateFile /run/forte-tls/peer.crt
 SSLCertificateKeyFile /run/forte-tls/peer.key
 <Directory /var/www/html>
   AllowOverride All
   Require all granted
 </Directory>
 <FilesMatch "^\.">
   Require all denied
 </FilesMatch>
</VirtualHost>
APACHE
printf '*\n!Dockerfile\n!PrepareNativeAuthority.php\n!src/\n!src/**\n' > "$work/.dockerignore"
docker build --build-arg "PHP_IMAGE=$PHP_IMAGE" --build-arg "COMPOSER_IMAGE=$COMPOSER_IMAGE" -t "$tag" "$work"
docker image inspect --format '{{.Id}}' "$tag"
docker run --rm --network none "$tag" php --version
docker run --rm --network none "$tag" composer --version
docker run --rm --network none "$tag" php -m
# Fresh database and app on one internal network; no external runtime federation.
docker network create --internal "$network" >/dev/null
password=$(openssl rand -hex 32)
docker run -d --name "$db" --network "$network" --network-alias forte-db \
  -e POSTGRES_USER=forte_fixture -e POSTGRES_DB=forte_fixture -e "POSTGRES_PASSWORD=$password" "$POSTGRES_IMAGE" >/dev/null
for i in {1..60}; do docker exec "$db" pg_isready -U forte_fixture -d forte_fixture >/dev/null 2>&1 && break; sleep 1; done
docker exec "$db" pg_isready -U forte_fixture -d forte_fixture >/dev/null
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U forte_fixture -d forte_fixture < "$work/src/install/schema_postgres.sql" >/dev/null
# Native config, never print credentials. Only dummy local account, no mail/SMS/relay.
cat > "$work/htconfig.php" <<PHP
<?php
\$db_host='forte-db'; \$db_port=5432; \$db_user='forte_fixture'; \$db_pass='$password'; \$db_data='forte_fixture'; \$db_type=1; \$db_vrsn='18';
App::\$config['system']['baseurl']='https://forte-managed.test';
App::\$config['system']['sitename']='Disposable Forte';
App::\$config['system']['timezone']='UTC';
App::\$config['system']['location_hash']='$(openssl rand -hex 24)';
App::\$config['system']['directory_mode']=DIRECTORY_MODE_STANDALONE;
App::\$config['system']['access_policy']=ACCESS_PRIVATE;
App::\$config['system']['verify_email']=1;
App::\$config['system']['max_imported_follow']=0;
App::\$config['system']['theme']='fresh';
App::\$config['system']['content_security_policy']=1;
App::\$config['system']['register_policy']=REGISTER_CLOSED;
App::\$config['system']['admin_email']='';
App::\$config['system']['php_path']='php';
App::\$config['system']['public_stream_mode']=PUBLIC_STREAM_NONE;
App::\$config['system']['object_sign_mldsa']=0;
App::\$config['system']['accept_unsigned_relay']=0;
App::\$config['system']['conversations']=1;
App::\$config['system']['transport_security_header']=1;
App::\$config['system']['ssl_cookie_protection']=1;
App::\$config['system']['loglevel']=0;
PHP
unset password
chmod 644 "$work/htconfig.php" # container user needs read; enclosing directory remains 0700
# CA mounted independently; no global TLS verification disable.
docker run -d --name "$app" --network "$network" --network-alias forte-managed.test -p 127.0.0.1:443:443 \
  -v "$work/peer.key:/run/forte-tls/peer.key:ro" -v "$work/peer.crt:/run/forte-tls/peer.crt:ro" \
  -v "$work/ca.crt:/usr/local/share/ca-certificates/forte-fixture.crt:ro" \
  -v "$work/htconfig.php:/var/www/html/.htconfig.php:ro" \
  -v "$work/apache.conf:/etc/apache2/sites-enabled/forte-fixture.conf:ro" \
  "$tag" sh -ec 'update-ca-certificates >/dev/null; apache2-foreground' >/dev/null
ready=false
for i in {1..40}; do
  if curl --silent --show-error --cacert "$work/ca.crt" --max-time 3 --output /dev/null https://forte-managed.test/; then ready=true; break; fi
  sleep 1
done
[[ "$ready" == true ]]
# Native schema starts empty, native helper creates only disposable identities/posts.
# No direct account/key/item inserts and no outbound transport.
docker exec --user www-data -e FORTE_MANAGED_FIXTURE=disposable-confirmed "$app" php /opt/forte-proof/PrepareNativeAuthority.php > "$work/manifest.json"
# Retrieve actual native actor and activity HTTPS responses, independently verify signatures.
cp "$FORTE_FIXTURE_DIR/VerifyNativeAuthority.mjs" "$verifyfile"
NODE_EXTRA_CA_CERTS="$work/ca.crt" node "$verifyfile" "$work/manifest.json" "$work/old-authority.json"
# Genuine native actor withdrawal; this is not a mutation of a copied public map.
# Exact named local alpha only, both DID identities explicitly fenced in helper.
mapfile -t dids < <(node -e 'for(const a of JSON.parse(require("node:fs").readFileSync(process.argv[1])).actors) console.log(a.did)' "$work/manifest.json")
[[ ${#dids[@]} == 2 ]]
docker exec --user www-data -e FORTE_MANAGED_FIXTURE=disposable-confirmed "$app" php /opt/forte-proof/PrepareNativeAuthority.php withdraw "${dids[0]}" "${dids[1]}"
docker restart "$app" >/dev/null
ready=false
for i in {1..40}; do
  if curl --silent --show-error --cacert "$work/ca.crt" --max-time 3 --output /dev/null https://forte-managed.test/; then ready=true; break; fi
  sleep 1
done
[[ "$ready" == true ]]
NODE_EXTRA_CA_CERTS="$work/ca.crt" node "$verifyfile" "$work/manifest.json" "$work/old-authority.json" withdrawn
# Phase 1 only: actual actor/GET wire. Native inbox, follow, remote managed reply and
# managed receiver/store receipt remain separate phase-2 gates. A native
# channel withdrawal and app restart above qualify only fresh actor authority.
