#!/bin/sh
set -eu
umask 077
root=${HH_DATA_DIR:-/data}
case "$root" in /*) ;; *) exit 1 ;; esac
mkdir -p "$root"
[ -d "$root" ] && [ -w "$root" ] || { echo "Need a writable private volume at $root" >&2; exit 1; }
export HOME="$root/home" HH_DATA_DIR="$root" HH_CONFIG="$root/hh.json" CODEX_HOME="$root/home/.codex"
export HH_PORT=${HH_PORT:-8080} HH_GATEWAY_EXPOSURE=${HH_GATEWAY_EXPOSURE:-lan}
case "$HH_GATEWAY_EXPOSURE" in
  loopback) export HH_HOST=127.0.0.1 ;;
  lan|trusted-proxy) : "${HH_PUBLIC_URL:?Set the exact external origin}"; export HH_HOST=0.0.0.0 ;;
  *) exit 1 ;;
esac
mkdir -p "$CODEX_HOME" "$root/keys" "$root/workspaces"
chmod 700 "$HOME" "$CODEX_HOME" "$root/keys" "$root/workspaces"
cd "$root"
if [ ! -e hh.json ]; then
  echo '{"version":1}' > hh.json.new
  mv hh.json.new hh.json
fi
if [ ! -e native-profiles.json ]; then
  node -e 'const fs=require("node:fs");fs.writeFileSync("native-profiles.json.new",JSON.stringify({profiles:[{profileId:"codex",kind:"codex",cwd:"workspaces",command:"codex",codexHome:process.env.CODEX_HOME},{profileId:"antigravity",kind:"antigravity",cwd:"workspaces",command:"agy"}]})+"\n")'
  mv native-profiles.json.new native-profiles.json
else
  node -e 'const fs=require("node:fs");try{const c=JSON.parse(fs.readFileSync("native-profiles.json","utf8"));if(c&&Array.isArray(c.profiles)){let changed=false;for(const p of c.profiles){if(p&&p.kind==="codex"&&!p.codexHome){p.codexHome=process.env.CODEX_HOME;changed=true}}if(changed){fs.writeFileSync("native-profiles.json.new",JSON.stringify(c)+"\n");fs.renameSync("native-profiles.json.new","native-profiles.json")}}}catch(e){console.error("warn: failed to patch native-profiles.json:",e&&e.message||e)}'
fi
if [ "${HH_API_TOKEN+x}" != x ]; then
  if [ ! -e keys/api-token ]; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > keys/api-token.new
    mv keys/api-token.new keys/api-token
  fi
  HH_API_TOKEN=$(cat keys/api-token)
  export HH_API_TOKEN
fi
: "${HH_API_TOKEN:?Empty token}"
export HH_CREDENTIAL_KEY_FILE="$root/keys/master"
exec hh-runtime
