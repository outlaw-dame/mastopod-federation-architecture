#!/usr/bin/env bash
# Hosted-only fixture: no real instance/account, no external runtime network.
set -euo pipefail
: "${FORTE_SOURCE_DIR:?official exact checkout required}"
: "${FORTE_FIXTURE_DIR:?fixture scripts required}"
: "${SIDECAR_DIR:?locked sidecar checkout required}"
: "${PHP_IMAGE:?pin php official image by sha256}"
: "${COMPOSER_IMAGE:?pin composer official image by sha256}"
: "${POSTGRES_IMAGE:?pin postgres official image by sha256}"
: "${NODE_IMAGE:?pin independent Node observer by sha256}"
for image in "$PHP_IMAGE" "$COMPOSER_IMAGE" "$POSTGRES_IMAGE" "$NODE_IMAGE"; do
  [[ "$image" =~ @sha256:[a-f0-9]{64}$ ]] || { echo 'unqualified image pin'; exit 2; }
done
source_sha=fed0024e5e81ccdc183b2e9d2e5d5a688bc3fb98
[[ $(git -C "$FORTE_SOURCE_DIR" rev-parse HEAD) == "$source_sha" ]]
[[ -z $(git -C "$FORTE_SOURCE_DIR" status --porcelain --untracked-files=no) ]]
[[ -f "$SIDECAR_DIR/package-lock.json" && -d "$SIDECAR_DIR/node_modules" ]]
# Dedicated disposable GitHub runner only: internal native HTTPS root and cleanup traps.
[[ ${GITHUB_ACTIONS:-} == true && ${FORTE_MANAGED_FIXTURE:-} == disposable-confirmed ]]
work=$(mktemp -d "${RUNNER_TEMP}/forte-managed.XXXXXX")
nonce=$(basename "$work" | tr '[:upper:].' '[:lower:]-')
network="$nonce-net"; db="$nonce-db"; app="$nonce-app"; tag="$nonce-image"
phase=fixture-initialization
step(){ phase="$1"; printf 'native fixture phase: %s\n' "$phase"; }
cleanup(){
  rc=$?
  if (( rc != 0 )); then
    printf 'native fixture failed: phase=%s exit=%d\n' "$phase" "$rc" >&2
    for container in "$app" "$db"; do
      docker inspect --format '{{.Name}} state={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$container" 2>/dev/null || true
    done
    # Report only whether native output was produced, never dump raw stdout/logs.
    for f in manifest.json withdrawal.out old-authority.json; do
      if [[ -f "$work/public/$f" ]]; then printf '%s bytes=%s\n' "$f" "$(wc -c < "$work/public/$f")" >&2; fi
    done
  fi
  docker rm -fv "$app" "$db" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker image rm "$tag" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
umask 077
mkdir "$work/public"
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
RUN install -d -m 0755 /opt/forte-proof
COPY --chmod=0444 PrepareNativeAuthority.php /opt/forte-proof/PrepareNativeAuthority.php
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
step build-native-php-and-composer
docker build --build-arg "PHP_IMAGE=$PHP_IMAGE" --build-arg "COMPOSER_IMAGE=$COMPOSER_IMAGE" -t "$tag" "$work"
docker image inspect --format '{{.Id}}' "$tag"
docker run --rm --network none "$tag" php --version
docker run --rm --network none "$tag" composer --version
docker run --rm --network none "$tag" php -m
# Fresh database and app on one internal network; no external runtime federation.
step independent-observer-image
docker pull "$NODE_IMAGE" >/dev/null
docker run --rm --network none "$NODE_IMAGE" node --version
step isolated-network-and-postgres-start
docker network create --internal "$network" >/dev/null
password=$(openssl rand -hex 32)
docker run -d --name "$db" --network "$network" --network-alias forte-db \
  -e POSTGRES_USER=forte_fixture -e POSTGRES_DB=forte_fixture -e "POSTGRES_PASSWORD=$password" "$POSTGRES_IMAGE" >/dev/null
step postgres-permanent-tcp-readiness
# The official image starts a temporary socket-only server during init. Wait
# for its permanent TCP listener, then verify actual authenticated database.
for i in {1..60}; do docker exec "$db" pg_isready -h 127.0.0.1 -U forte_fixture -d forte_fixture >/dev/null 2>&1 && break; sleep 1; done
docker exec "$db" pg_isready -h 127.0.0.1 -U forte_fixture -d forte_fixture >/dev/null
[[ $(docker exec -e "PGPASSWORD=$password" "$db" psql -h 127.0.0.1 -X -At -v ON_ERROR_STOP=1 -U forte_fixture -d forte_fixture -c 'SELECT current_database()') == forte_fixture ]]
step postgres-native-schema-import
docker exec -i -e "PGPASSWORD=$password" "$db" psql -h 127.0.0.1 -X -v ON_ERROR_STOP=1 -U forte_fixture -d forte_fixture < "$work/src/install/schema_postgres.sql" >/dev/null
[[ $(docker exec -e "PGPASSWORD=$password" "$db" psql -h 127.0.0.1 -X -At -v ON_ERROR_STOP=1 -U forte_fixture -d forte_fixture -c "SELECT count(*) FROM account") == 0 ]]
# Native config, never print credentials. Only dummy local account, no mail/SMS/relay.
step native-config-and-apache-start
cat > "$work/htconfig.php" <<PHP
<?php
\$db_host='forte-db';
\$db_port=5432;
\$db_user='forte_fixture';
\$db_pass='$password';
\$db_data='forte_fixture';
\$db_type=1;
\$db_vrsn='18';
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
# Forte's incumbent .env documents this native URL option. Its discrete-field
# PostgreSQL default driver label pdo_postgres is absent from locked DBAL 3.10.7;
# the documented postgresql URL scheme maps to pdo_pgsql before driver lookup.
printf 'DATABASE_URL="postgresql://forte_fixture:%s@forte-db:5432/forte_fixture?serverVersion=18"\n' "$password" > "$work/env.local"
unset password
chmod 644 "$work/htconfig.php" "$work/env.local" # enclosing directory 0700; fixture-only dummy DB credentials
# CA mounted independently; no global TLS verification disable.
docker run -d --name "$app" --network "$network" --network-alias forte-managed.test \
  -v "$work/peer.key:/run/forte-tls/peer.key:ro" -v "$work/peer.crt:/run/forte-tls/peer.crt:ro" \
  -v "$work/ca.crt:/usr/local/share/ca-certificates/forte-fixture.crt:ro" \
  -v "$work/htconfig.php:/var/www/html/.htconfig.php:ro" \
  -v "$work/env.local:/var/www/html/.env.local:ro" \
  -v "$work/apache.conf:/etc/apache2/sites-enabled/forte-fixture.conf:ro" \
  "$tag" sh -ec 'update-ca-certificates >/dev/null; apache2-foreground' >/dev/null
step native-apache-trusted-https-transport-only
# Host published ports are intentionally not usable on the isolated internal
# bridge. Run a separate pinned observer on that same bridge, with only public
# proof evidence/CA and locked verifier dependencies mounted. No private key,
# native config, database access, host alias, published port or external egress.
[[ $(docker network inspect --format '{{.Internal}}' "$network") == true ]]
[[ $(docker inspect --format '{{len .HostConfig.PortBindings}}' "$app") == 0 ]]
docker exec "$app" apache2ctl -t
observe(){
  local ip
  ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$app")
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
  docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges --read-only \
    -e NODE_EXTRA_CA_CERTS=/proof/ca.crt -e "FORTE_EXPECTED_IP=$ip" \
    -v "$work/ca.crt:/proof/ca.crt:ro" -v "$SIDECAR_DIR/node_modules:/proof/node_modules:ro" \
    -v "$FORTE_FIXTURE_DIR/VerifyNativeAuthority.mjs:/proof/VerifyNativeAuthority.mjs:ro" \
    -v "$work/public:/proof/evidence:rw" "$NODE_IMAGE" node "$@"
}
ready_https(){
  observe -e 'const dns=require("node:dns").promises; const wait=()=>new Promise(r=>setTimeout(r,1000)); (async()=>{let status=0,code="none";for(let i=0;i<40;i++){try{const a=await dns.lookup("forte-managed.test",{all:true,family:4});if(a.length!==1||a[0].address!==process.env.FORTE_EXPECTED_IP)throw Object.assign(Error(),{code:"WRONG_DNS"});const r=await fetch("https://forte-managed.test/",{redirect:"manual",signal:AbortSignal.timeout(3000)});status=r.status;await r.body?.cancel();if(status>=100&&status<=599){console.log("actual isolated TLS transport root status="+status+" exact private DNS; NOT native actor readiness");return;}}catch(e){code=e.cause?.code??e.code??e.name;}await wait();}console.error("native HTTPS transport unavailable: status="+status+" class="+code);process.exit(1);})().catch(()=>process.exit(1));'
}
ready_https
# Native schema starts empty, native helper creates only disposable identities/posts.
# No direct account/key/item inserts and no outbound transport.
step locked-native-doctrine-postgres-connectivity
# Exercise the exact locked driver's documented URL mapping and authenticated
# database before native bootstrap. Do not change the upstream code or print URL.
docker exec --user www-data "$app" php -r 'try { require "vendor/autoload.php"; (new Symfony\Component\Dotenv\Dotenv())->bootEnv(".env"); $c=Doctrine\DBAL\DriverManager::getConnection(["url"=>$_ENV["DATABASE_URL"],"driver"=>"pdo_postgres"]); if (($c->getParams()["driver"]??null)!=="pdo_pgsql" || $c->fetchOne("SELECT current_database()")!=="forte_fixture") throw new RuntimeException(); echo "actual locked native Doctrine PostgreSQL URL mapping and authenticated DB passed\n"; } catch(Throwable $e) {fwrite(STDERR,"native Doctrine DB failure: ".get_class($e)."\n"); exit(1); }'
step native-db-and-account-post-bootstrap
# PHP emits only explicit fixture labels or sanitized exception class/file/line.
# Preserve original stdout privately for exact JSON, never echo it on failure.
docker exec --user www-data "$app" sh -ec 'test -x /opt/forte-proof && test -r /opt/forte-proof/PrepareNativeAuthority.php && test -r /var/www/html/boot.php && test -r /var/www/html/.htconfig.php; printf "native www-data fixture and startup files readable\\n"'
docker exec --user www-data "$app" php -l /opt/forte-proof/PrepareNativeAuthority.php
docker exec --user www-data -e FORTE_MANAGED_FIXTURE=disposable-confirmed "$app" php /opt/forte-proof/PrepareNativeAuthority.php > "$work/public/manifest.json"
step native-public-manifest-parse
node -e 'try {const m=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));if(m.actors?.length!==2)throw Error()} catch {console.error("invalid native public manifest");process.exit(1)}' "$work/public/manifest.json"
# Retrieve actual native actor and activity HTTPS responses, independently verify signatures.
step native-http-authority-and-crypto
observe /proof/VerifyNativeAuthority.mjs /proof/evidence/manifest.json /proof/evidence/old-authority.json
# Genuine native actor withdrawal; this is not a mutation of a copied public map.
# Exact named local alpha only, both DID identities explicitly fenced in helper.
mapfile -t dids < <(node -e 'for(const a of JSON.parse(require("node:fs").readFileSync(process.argv[1])).actors) console.log(a.did)' "$work/public/manifest.json")
[[ ${#dids[@]} == 2 ]]
step native-channel-withdrawal
docker exec --user www-data -e FORTE_MANAGED_FIXTURE=disposable-confirmed "$app" php /opt/forte-proof/PrepareNativeAuthority.php withdraw "${dids[0]}" "${dids[1]}" > "$work/public/withdrawal.out"
step native-app-restart
docker restart "$app" >/dev/null
step native-apache-trusted-https-transport-only
ready_https
step native-fresh-authority-after-withdrawal
observe /proof/VerifyNativeAuthority.mjs /proof/evidence/manifest.json /proof/evidence/old-authority.json withdrawn
# Phase 1 only: actual actor/GET wire. Native inbox, follow, remote managed reply and
# managed receiver/store receipt remain separate phase-2 gates. A native
# channel withdrawal and app restart above qualify only fresh actor authority.
