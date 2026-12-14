#!/bin/sh
# One-time (idempotent) setup after `docker compose up -d`:
#   - Keycloak realm `maple`: self-registration with email verification, SMTP, password reset
#   - public OIDC client `maple-web` (code flow + PKCE) and realm role `maple-root` (Maple IT admins)
#   - the first IT admin user, and optionally the first organization
# Usage: scripts/bootstrap.sh <it-admin-email> [<first-org-id> <first-org-name> <org-admin-email>]
set -eu
umask 077 # secrets files and temp files must never be world-readable
cd "$(dirname "$0")/.."
. ./.env
IT_EMAIL=${1:?usage: bootstrap.sh <it-admin-email> [org-id org-name org-admin-email]}

kc() { docker compose exec -T keycloak /opt/keycloak/bin/kcadm.sh "$@"; }
kc config credentials --server http://localhost:8080 --realm master \
	--user "$KEYCLOAK_ADMIN_USER" --password "$KEYCLOAK_ADMIN_PASSWORD" >/dev/null

if ! kc get realms/maple >/dev/null 2>&1; then
	kc create realms -s realm=maple -s enabled=true -s registrationAllowed=true \
		-s registrationEmailAsUsername=true -s verifyEmail=true -s loginWithEmailAllowed=true \
		-s duplicateEmailsAllowed=false -s resetPasswordAllowed=true -s rememberMe=true
	echo "realm maple created"
fi

# Users see Maple-styled sign-in pages; only the admin console keeps Keycloak's look.
kc update realms/maple -s loginTheme=maple -s emailTheme=maple -s "displayName=${REALM_DISPLAY_NAME:-Maple}"

# Brute-force lockout, password policy and session lifetimes (re-applied on every run).
kc update realms/maple -s bruteForceProtected=true -s 'passwordPolicy=length(10)' \
	-s ssoSessionIdleTimeout=7200 -s ssoSessionMaxLifespan=43200

# SMTP for verification and password-reset mail, parsed from SMTP_URL (smtp[s]://user:pass@host:port).
if [ -n "${SMTP_URL:-}" ]; then
	scheme=${SMTP_URL%%://*}; rest=${SMTP_URL#*://}
	creds=""; case "$rest" in *@*) creds=${rest%@*}; rest=${rest##*@};; esac
	host=${rest%%:*}; port=${rest##*:}; [ "$port" = "$rest" ] && port=$([ "$scheme" = smtps ] && echo 465 || echo 587)
	# The URL carries the user and password percent-encoded ("@" is %40); Keycloak needs them plain.
	urldecode() {
		s=$1; out=""
		while [ -n "$s" ]; do
			case $s in
			%[0-9A-Fa-f][0-9A-Fa-f]*) h=${s#%}; h=${h%"${h#??}"}; out="$out$(printf "\\$(printf %03o "0x$h")")"; s=${s#%??} ;;
			*) out="$out${s%"${s#?}"}"; s=${s#?} ;;
			esac
		done
		printf %s "$out"
	}
	user=$(urldecode "${creds%%:*}"); pass=$(urldecode "${creds#*:}")
	ssl=$([ "$scheme" = smtps ] && echo true || echo false)
	starttls=$([ "$scheme" = smtps ] && echo false || echo true)
	kc update realms/maple -s "smtpServer.host=$host" -s "smtpServer.port=$port" \
		-s "smtpServer.from=$EMAIL_FROM" -s "smtpServer.ssl=$ssl" -s "smtpServer.starttls=$starttls" \
		-s "smtpServer.auth=$([ -n "$user" ] && echo true || echo false)" \
		-s "smtpServer.user=$user" -s "smtpServer.password=$pass"
	echo "realm SMTP set to $host:$port"
fi

web_id() { kc get clients -r maple -q clientId=maple-web --fields id --format csv --noquotes; }
if [ -z "$(web_id)" ]; then
	kc create clients -r maple -s clientId=maple-web -s publicClient=true -s standardFlowEnabled=true \
		-s directAccessGrantsEnabled=false -s 'attributes."pkce.code.challenge.method"=S256'
	echo "client maple-web created"
fi
# Always re-applied, so changing APP_HOST (or upgrading) fixes the client too.
kc update "clients/$(web_id)" -r maple -s "baseUrl=https://$APP_HOST/sign-in" \
	-s "redirectUris=[\"https://$APP_HOST/sign-in\"]" -s "webOrigins=[\"https://$APP_HOST\"]" \
	-s "attributes.\"post.logout.redirect.uris\"=https://$APP_HOST/*"

# Confidential service-account client the API uses to manage users (and nothing else).
: "${MAPLE_OIDC_ADMIN_CLIENT_SECRET:?set MAPLE_OIDC_ADMIN_CLIENT_SECRET (scripts/gen-secrets.sh)}"
admin_id() { kc get clients -r maple -q clientId=maple-admin --fields id --format csv --noquotes; }
if [ -z "$(admin_id)" ]; then
	kc create clients -r maple -s clientId=maple-admin -s publicClient=false -s serviceAccountsEnabled=true \
		-s standardFlowEnabled=false -s directAccessGrantsEnabled=false
	echo "client maple-admin created"
fi
kc update "clients/$(admin_id)" -r maple -s publicClient=false -s serviceAccountsEnabled=true \
	-s standardFlowEnabled=false -s directAccessGrantsEnabled=false -s "secret=$MAPLE_OIDC_ADMIN_CLIENT_SECRET"
for role in view-users manage-users; do
	kc add-roles -r maple --uusername service-account-maple-admin --cclientid realm-management --rolename "$role"
done

# Optional: users cannot open Keycloak's account console (no manage-account in default roles).
# KEYCLOAK_CLOSE_ACCOUNT_CONSOLE=0 puts it back.
if [ "${KEYCLOAK_CLOSE_ACCOUNT_CONSOLE:-1}" = 1 ]; then
	kc remove-roles -r maple --rname default-roles-maple --cclientid account --rolename manage-account \
		|| echo "warning: could not remove manage-account from default roles" >&2
else
	kc add-roles -r maple --rname default-roles-maple --cclientid account --rolename manage-account \
		|| echo "warning: could not restore manage-account" >&2
fi

kc get roles/maple-root -r maple >/dev/null 2>&1 || kc create roles -r maple -s name=maple-root \
	-s 'description=Maple IT administrator (all organizations)'

if [ -z "$(kc get users -r maple -q email="$IT_EMAIL" -q exact=true --fields id --format csv --noquotes)" ]; then
	temp=$(openssl rand -base64 18)
	# A name up front, or Keycloak stops the first sign-in at "update your profile".
	kc create users -r maple -s username="$IT_EMAIL" -s email="$IT_EMAIL" -s enabled=true -s emailVerified=true \
		-s firstName=IT -s lastName=Admin
	kc set-password -r maple --username "$IT_EMAIL" --new-password "$temp" --temporary
	echo "IT admin $IT_EMAIL created, temporary password: $temp (must change at first sign-in)"
fi
kc add-roles -r maple --uusername "$IT_EMAIL" --rolename maple-root

if [ $# -ge 4 ]; then
	api="https://$API_HOST"
	# CURL_OPTS=-k when testing on *.localhost with Caddy's local CA.
	login=$(curl -fsS ${CURL_OPTS:-} "$api/api/auth/login" -H 'content-type: application/json' \
		-d "{\"password\":\"$MAPLE_ROOT_PASSWORD\"}") || { echo "root login failed" >&2; exit 1; }
	token=$(printf %s "$login" | sed -E 's/.*"token":"([^"]+)".*/\1/')
	curl -fsS ${CURL_OPTS:-} "$api/api/directory/orgs" -H "authorization: Bearer $token" -H 'content-type: application/json' \
		-d "{\"id\":\"$2\",\"name\":\"$3\",\"adminEmail\":\"$4\"}" >/dev/null \
		|| { echo "creating org $2 failed" >&2; exit 1; }
	echo "org $2 created; invitation sent to $4"
fi
echo "done. Sign in at https://$APP_HOST"
