#!/bin/sh
# Downloads DB-IP's free IP-to-country database (CC BY 4.0, updated monthly)
# into the data folder. Run it once, then monthly (cron or a systemd timer),
# and restart the app so it picks up the new file.
set -eu
dir="${1:-$(dirname "$0")/../data}"
month="$(date +%Y-%m)"
tmp="$(mktemp)"
curl -fsSL "https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz" | gunzip > "$tmp"
mv "$tmp" "$dir/country.mmdb"
chmod 644 "$dir/country.mmdb"
echo "Saved $dir/country.mmdb ($month)"
