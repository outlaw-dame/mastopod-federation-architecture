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
: "${COREDNS_IMAGE:?pin official CoreDNS authoritative server by sha256}"
for image in "$PHP_IMAGE" "$COMPOSER_IMAGE" "$POSTGRES_IMAGE" "$NODE_IMAGE" "$COREDNS_IMAGE"; do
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
network="$nonce-net"; db="$nonce-db"; app="$nonce-app"; tag="$nonce-image"; dns="$nonce-dns"
# One isolated fixture bridge; no published ports, no host DNS alteration.
fixture_subnet=172.29.254.0/24; dns_ip=172.29.254.53; db_static_ip=172.29.254.10; app_static_ip=172.29.254.20
phase=fixture-initialization
step(){ phase="$1"; printf 'native fixture phase: %s\n' "$phase"; }
cleanup(){
  rc=$?
  if (( rc != 0 )); then
    printf 'native fixture failed: phase=%s exit=%d\n' "$phase" "$rc" >&2
    for container in "$app" "$db" "$dns"; do
      docker inspect --format '{{.Name}} state={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$container" 2>/dev/null || true
    done
    # Report only whether native output was produced, never dump raw stdout/logs.
    for f in manifest.json withdrawal.out old-authority.json; do
      if [[ -f "$work/public/$f" ]]; then printf '%s bytes=%s\n' "$f" "$(wc -c < "$work/public/$f")" >&2; fi
    done
  fi
  docker rm -fv "$app" "$db" "$dns" >/dev/null 2>&1 || true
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
 # A fixture-only traversal directory may be materialized after exact authz
 # diagnostics. Never permit direct directory access or indexing.
 <Directory /var/www/html/.well-known>
   Options -Indexes
 </Directory>
 RedirectMatch 404 "^/[.]well-known/?$"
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
docker network create --internal --subnet "$fixture_subnet" "$network" >/dev/null
step isolated-authoritative-email-zone
# .test is reserved for fixtures. Proper authoritative records, no forward,
# no wildcard, no public domains, no SMTP service, no alternate upstream DNS.
mkdir "$work/dns"
cat > "$work/dns/Corefile" <<'CORE'
forte-fixture.test:53 {
    file /zones/email.db
    errors
}
forte-managed.test:53 {
    file /zones/actor.db
    errors
}
forte-db:53 {
    file /zones/db.db
    errors
}
CORE
cat > "$work/dns/email.db" <<DNS
\$ORIGIN forte-fixture.test.
\$TTL 60
@ IN SOA ns.forte-fixture.test. hostmaster.forte-fixture.test. (1 60 60 60 60)
@ IN NS ns.forte-fixture.test.
@ IN A $dns_ip
@ IN MX 10 mx.forte-fixture.test.
ns IN A $dns_ip
mx IN A $dns_ip
DNS
cat > "$work/dns/actor.db" <<DNS
\$ORIGIN forte-managed.test.
\$TTL 60
@ IN SOA ns.forte-fixture.test. hostmaster.forte-fixture.test. (1 60 60 60 60)
@ IN NS ns.forte-fixture.test.
@ IN A $app_static_ip
DNS
cat > "$work/dns/db.db" <<DNS
\$ORIGIN forte-db.
\$TTL 60
@ IN SOA ns.forte-fixture.test. hostmaster.forte-fixture.test. (1 60 60 60 60)
@ IN NS ns.forte-fixture.test.
@ IN A $db_static_ip
DNS
# Docker's internal bridge blocks ordinary external DNS forwarding. Point only
# the native disposable app at the on-bridge authority directly, with no other
# nameserver or host DNS edits. Preserve actual private aliases as exact records.
printf 'nameserver %s\noptions ndots:1 timeout:2 attempts:2\n' "$dns_ip" > "$work/native-resolv.conf"
chmod 644 "$work/dns/Corefile" "$work/dns/email.db" "$work/dns/actor.db" "$work/dns/db.db" "$work/native-resolv.conf"
chmod 755 "$work/dns"
docker pull "$COREDNS_IMAGE" >/dev/null
docker run --rm --pull never --network none "$COREDNS_IMAGE" -version | grep -F 'CoreDNS-1.15.0'
docker run -d --pull never --name "$dns" --network "$network" --ip "$dns_ip" \
  --read-only --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
  -v "$work/dns:/zones:ro" "$COREDNS_IMAGE" -conf /zones/Corefile >/dev/null
[[ $(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$dns") == "$dns_ip" ]]
[[ $(docker inspect --format '{{len .HostConfig.PortBindings}}' "$dns") == 0 ]]
password=$(openssl rand -hex 32)
docker run -d --name "$db" --network "$network" --network-alias forte-db --ip "$db_static_ip" \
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
docker run -d --name "$app" --network "$network" --network-alias forte-managed.test --ip "$app_static_ip" \
  -v "$work/native-resolv.conf:/etc/resolv.conf:ro" \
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
step native-rewrite-file-readability
# git archive extraction under the fixture's umask can leave the source
# mode 0600. Docker COPY sets the source owner to www-data, but root's
# cp may create a root-owned unreadable .htaccess. Verify before any correction.
# Only fixture ownership may change: byte-exact native rules, mode, and
# virtual-host dotfile denial remain intact. Never relax native access policy.
apache_denial_counts(){
  docker logs "$app" 2>&1 | awk '
    /AH00529:/ { unreadable++ }
    /AH01630:/ { authz++ }
    /AH01276:/ { directory++ }
    END { printf "apache diagnostic unreadable_htaccess=%d authorization_denied=%d directory_index=%d\n", unreadable, authz, directory }'
}
apache_denial_counts
mode_owner=$(docker exec "$app" stat -c '%a:%u:%g' /var/www/html/.htaccess)
[[ "$mode_owner" =~ ^[0-7]+:[0-9]+:[0-9]+$ ]]
if docker exec --user www-data "$app" test -r /var/www/html/.htaccess; then
  echo "native rewrite rules before mode_owner=$mode_owner readable=true correction=false"
else
  echo "native rewrite rules before mode_owner=$mode_owner readable=false"
  if [[ "$mode_owner" == '600:0:0' ]] && docker exec "$app" sh -ec 'test -f /var/www/html/.htaccess && test ! -L /var/www/html/.htaccess && cmp -s /var/www/html/htaccess.dist /var/www/html/.htaccess'; then
    docker exec "$app" chown --no-dereference www-data:www-data /var/www/html/.htaccess
    after=$(docker exec "$app" stat -c '%a:%u:%g' /var/www/html/.htaccess)
    [[ "$after" == '600:33:33' ]]
    docker exec "$app" cmp -s /var/www/html/htaccess.dist /var/www/html/.htaccess
    docker exec --user www-data "$app" test -r /var/www/html/.htaccess
    echo "native rewrite rules after mode_owner=$after readable=true correction=fixture-owner-only exact_bytes=true"
  else
    echo 'native rewrite rules ownership guard did not match; absent correction'
  fi
fi
# Check dotfile denial without consuming or logging response content.
observe -e 'fetch("https://forte-managed.test/.htaccess",{redirect:"error",signal:AbortSignal.timeout(3000)}).then(async r=>{await r.body?.cancel();console.log("native dotfile denial status="+r.status);if(![403,404].includes(r.status))process.exitCode=1}).catch(()=>process.exit(1))'
ready_https
apache_denial_counts
# Native schema starts empty, native helper creates only disposable identities/posts.
# No direct account/key/item inserts and no outbound transport.
step scoped-native-peer-dns
# Existing Docker service aliases must remain exact via the private authority's
# explicit records. Assert the app container has only that nameserver.
db_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$db")
app_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$app")
[[ "$db_ip" == "$db_static_ip" && "$app_ip" == "$app_static_ip" ]]
[[ $(docker exec "$app" awk '/^nameserver[[:space:]]/ {print $2}' /etc/resolv.conf) == "$dns_ip" ]]
docker exec --user www-data -e "EXPECTED_DB_IP=$db_ip" -e "EXPECTED_APP_IP=$app_ip" -e "EXPECTED_DNS_IP=$dns_ip" "$app" php -r 'if (gethostbyname("forte-db")!==getenv("EXPECTED_DB_IP") || gethostbyname("forte-managed.test")!==getenv("EXPECTED_APP_IP")) {fwrite(STDERR,"native private aliases mismatch\\n");exit(1);} $a=@dns_get_record("forte-fixture.test",DNS_A);$mx=@dns_get_record("forte-fixture.test",DNS_MX);$ns=@dns_get_record("forte-fixture.test",DNS_NS);$soa=@dns_get_record("forte-fixture.test",DNS_SOA);$aaaa=@dns_get_record("forte-fixture.test",DNS_AAAA);$cname=@dns_get_record("forte-fixture.test",DNS_CNAME);if (!is_array($a)||count($a)!==1||$a[0]["ip"]!==getenv("EXPECTED_DNS_IP")||!is_array($mx)||count($mx)!==1||rtrim($mx[0]["target"],".")!=="mx.forte-fixture.test"||!is_array($ns)||count($ns)!==1||rtrim($ns[0]["target"],".")!=="ns.forte-fixture.test"||!is_array($soa)||count($soa)!==1||$aaaa!==[]||$cname!==[]) {fwrite(STDERR,"native private DNS positive/NODATA contract failed\\n");exit(1);} echo "actual PHP private aliases and authoritative A/MX/NS/SOA, AAAA/CNAME NODATA passed\\n";'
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
# Classify the actual filesystem route and authorization denial without
# printing request URLs, raw server errors, or upstream rewrite rules.
docker exec "$app" sh -ec '
  p=/var/www/html/.well-known
  if test -L "$p"; then state=symlink
  elif test -d "$p"; then state=directory
  elif test -f "$p"; then state=file
  elif test -e "$p"; then state=other
  else state=absent; fi
  printf "native well-known filesystem state=%s\n" "$state"
  cmp -s /var/www/html/htaccess.dist /var/www/html/.htaccess
  LC_ALL=C awk '"'"'
    tolower($1) == "rewriterule" {
      rules++
      if (index(tolower($2), "well-known")) wellknown++
      if (index(tolower($3), "index.php")) frontcontroller++
    }
    tolower($1) == "rewritecond" && index(tolower($2), "request_filename") {
      if (index($3, "!-f")) nonfile++
      if (index($3, "!-d")) nondirectory++
    }
    END { printf "native exact rewrite categories rules=%d explicit_wellknown=%d index_php_target=%d nonfile_condition=%d nondirectory_condition=%d\n", rules, wellknown, frontcontroller, nonfile, nondirectory }
  '"'"' /var/www/html/htaccess.dist
'
native_route_counts(){
  docker logs "$app" 2>&1 | awk '
    /AH01630:/ {
      pos=index($0,"client denied by server configuration: ")
      denied=pos ? substr($0,pos+length("client denied by server configuration: ")) : ""
      sub(/, referer: .*/, "", denied)
      sub(/\r$/, "", denied)
      if (denied=="/var/www/html/.well-known") wellknown++
      else if (index(denied,"/var/www/html/.well-known/")==1) descendant++
      else if (denied=="/var/www/html/.htaccess") dotfile++
      else if (index(denied,"uri /.well-known/")==1) uri++
      else other++
    }
    END { printf "%d %d %d %d %d\n", wellknown, descendant, dotfile, uri, other }'
}
before_counts=$(native_route_counts)
read -r before_wellknown before_descendant before_dotfile before_uri before_other <<< "$before_counts"
printf 'native actor denial before wellknown_file=%d descendant=%d dotfile=%d uri=%d other=%d\n' "$before_wellknown" "$before_descendant" "$before_dotfile" "$before_uri" "$before_other"
actor_ok=false
if observe /proof/VerifyNativeAuthority.mjs /proof/evidence/manifest.json /proof/evidence/old-authority.json; then actor_ok=true; fi
after_counts=$(native_route_counts)
read -r after_wellknown after_descendant after_dotfile after_uri after_other <<< "$after_counts"
printf 'native actor denial delta wellknown_file=%d descendant=%d dotfile=%d uri=%d other=%d\n' "$((after_wellknown-before_wellknown))" "$((after_descendant-before_descendant))" "$((after_dotfile-before_dotfile))" "$((after_uri-before_uri))" "$((after_other-before_other))"
apache_denial_counts
wellknown_layout(){
  docker exec "$app" sh -ec '
    p=/var/www/html/.well-known
    test -d "$p" && test ! -L "$p"
    test "$(stat -c %a:%u:%g "$p")" = 711:0:0
    test -z "$(ls -A "$p")"
    cmp -s /var/www/html/htaccess.dist /var/www/html/.htaccess
  '
  docker exec --user www-data "$app" sh -ec '
    p=/var/www/html/.well-known
    test -x "$p" && test ! -w "$p" && test ! -r "$p"
  '
}
wellknown_denials(){
  # Static fixture-only URLs; never read or print HTTP response content.
  observe -e 'const paths=["/.well-known","/.well-known/","/.htaccess","/.well-known/.fixture-denial-probe"]; (async()=>{for(const [i,p] of paths.entries()){const r=await fetch("https://forte-managed.test"+p,{redirect:"error",signal:AbortSignal.timeout(3000)});await r.body?.cancel();console.log("native protected control="+i+" status="+r.status);if(![403,404].includes(r.status))throw Error("protected control unexpectedly allowed")}})().catch(()=>process.exit(1))'
}
wellknown_corrected=false
if [[ "$actor_ok" == false &&
      $((after_wellknown-before_wellknown)) == 1 &&
      $((after_descendant-before_descendant)) == 0 &&
      $((after_dotfile-before_dotfile)) == 0 &&
      $((after_uri-before_uri)) == 0 &&
      $((after_other-before_other)) == 0 ]] &&
   docker exec "$app" sh -ec 'p=/var/www/html/.well-known; test ! -e "$p" && test ! -L "$p"; cmp -s /var/www/html/htaccess.dist /var/www/html/.htaccess'; then
  step native-fixture-wellknown-traversal
  # Apache stopped its directory walk on the missing dot segment BEFORE
  # per-directory rewrite. Let it traverse a real empty directory to the
  # nonexistent application path, while preserving all native rewrite and
  # file-deny rules. Root-owned non-writable/non-listable fixture only.
  docker exec "$app" sh -ec 'umask 077; mkdir -m 0711 /var/www/html/.well-known; chown root:root /var/www/html/.well-known'
  wellknown_layout
  # Harmless temporary zero-byte regular dotfile proves nested protection
  # even when the path exists; remove before exercising native routes.
  docker exec "$app" sh -ec 'install -m 0444 /dev/null /var/www/html/.well-known/.fixture-denial-probe'
  controls_ok=false
  if wellknown_denials; then controls_ok=true; fi
  docker exec "$app" rm -f /var/www/html/.well-known/.fixture-denial-probe
  [[ "$controls_ok" == true ]]
  wellknown_layout
  echo 'native fixture traversal directory: root-owned mode0711 empty, worker traverse-only; controls denied; native rewrite unchanged'
  wellknown_corrected=true
  step native-http-authority-and-crypto-after-traversal
  actor_ok=false
  if observe /proof/VerifyNativeAuthority.mjs /proof/evidence/manifest.json /proof/evidence/old-authority.json; then actor_ok=true; fi
  apache_denial_counts
fi
[[ "$actor_ok" == true ]]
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
if [[ "$wellknown_corrected" == true ]]; then
  wellknown_layout
  wellknown_denials
fi
step native-fresh-authority-after-withdrawal
observe /proof/VerifyNativeAuthority.mjs /proof/evidence/manifest.json /proof/evidence/old-authority.json withdrawn
# Phase 1 only: actual actor/GET wire. Native inbox, follow, remote managed reply and
# managed receiver/store receipt remain separate phase-2 gates. A native
# channel withdrawal and app restart above qualify only fresh actor authority.
