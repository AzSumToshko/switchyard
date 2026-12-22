#!/usr/bin/env bash
# Installs Switchyard's wake relay on an always-on Linux machine on the same network as the
# computer, over ssh, as a service of your own user there (systemctl --user): no sudo, and nothing
# outside your home folder on that machine. Run it on the computer Switchyard runs on.
#
#   bash tools/wake-relay/install.sh <ssh-host> --mac 00:00:5E:00:53:01
#   bash tools/wake-relay/install.sh <ssh-host> --remove
#
#   --mac MAC        a computer to wake; repeat for more. Switchyard shows it in Settings, Phone.
#   --bind IP        the address to listen on. Left out, the machine's Tailscale address, so only
#                    your own devices can reach it; the install stops when it has none.
#   --broadcast IP   the network's broadcast address. Left out, read on the machine.
#   --port N         where it listens (47619)
#   --ports 9,7      where the magic packet is sent
#   --secret S       the shared secret, 16 characters or more. Left out, a new one is made.
#   --no-save        do not put the relay's address and secret into ~/.switchyard/wake.json here
#
# What it puts on the machine:
#   ~/.local/share/switchyard-wake-relay/relay.py     the relay (Python 3, standard library only)
#   ~/.local/share/switchyard-wake-relay/relay.json   its settings, the secret included (mode 600)
#   ~/.config/systemd/user/switchyard-wake-relay.service
# The service starts with the machine only when your user there has "lingering" on. When it is
# off and turning it on needs an administrator, the install stops and says so.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
host="" macs=() bind="" broadcast="" port=47619 ports="9,7" secret="" save=1 remove=0
die() { echo "install.sh: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --mac) macs+=("${2:?--mac needs an address}"); shift 2 ;;
    --bind) bind="${2:?}"; shift 2 ;;
    --broadcast) broadcast="${2:?}"; shift 2 ;;
    --port) port="${2:?}"; shift 2 ;;
    --ports) ports="${2:?}"; shift 2 ;;
    --secret) secret="${2:?}"; shift 2 ;;
    --no-save) save=0; shift ;;
    --remove) remove=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$host" ] || die "one host only"; host="$1"; shift ;;
  esac
done
[ -n "$host" ] || die "name the machine to install on, as ssh knows it (for example: install.sh home --mac ...)"

user_systemctl='export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; systemctl --user'

if [ "$remove" = 1 ]; then
  ssh "$host" "$user_systemctl disable --now switchyard-wake-relay.service 2>/dev/null || true
    rm -f ~/.config/systemd/user/switchyard-wake-relay.service
    rm -rf ~/.local/share/switchyard-wake-relay
    $user_systemctl daemon-reload"
  echo "Removed the wake relay from $host."
  echo "Clear the relay in Switchyard (Settings, Phone) too, or delete ~/.switchyard/wake.json."
  exit 0
fi

# ---- what is asked for ----
[ ${#macs[@]} -gt 0 ] || die "say which computer to wake: --mac 00:00:5E:00:53:01 (Switchyard shows it in Settings, Phone)"
for mac in "${macs[@]}"; do
  [[ "$mac" =~ ^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$ ]] || die "not a MAC address: $mac"
done
ip_re='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
[ -z "$bind" ] || [[ "$bind" =~ $ip_re ]] || die "--bind takes an IPv4 address"
[ -z "$broadcast" ] || [[ "$broadcast" =~ $ip_re ]] || die "--broadcast takes an IPv4 address"
[[ "$port" =~ ^[0-9]+$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || die "--port takes a number from 1024 to 65535"
[[ "$ports" =~ ^[0-9]+(,[0-9]+)*$ ]] || die "--ports takes numbers separated by commas"
if [ -z "$secret" ]; then
  secret="$(openssl rand -hex 24 2>/dev/null || od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
fi
[[ "$secret" =~ ^[A-Za-z0-9._~-]{16,}$ ]] || die "the secret needs 16 or more letters, digits, or . _ ~ -"

# ---- what the machine has ----
echo "Looking at $host..."
probe="$(ssh "$host" 'command -v python3 >/dev/null && echo "PYTHON=$(python3 -c "import sys; print(sys.version_info >= (3, 8))")"
  echo "TAILSCALE=$(tailscale ip -4 2>/dev/null | head -n1)"
  echo "LINGER=$(loginctl show-user "$USER" -p Linger 2>/dev/null | cut -d= -f2)"
  dev="$(ip route show default 2>/dev/null | awk "{for (i = 1; i < NF; i++) if (\$i == \"dev\") { print \$(i + 1); exit }}")"
  [ -n "$dev" ] && echo "BROADCAST=$(ip -4 -o addr show dev "$dev" | awk "{for (i = 1; i < NF; i++) if (\$i == \"brd\") { print \$(i + 1); exit }}")"
  true')"
value() { printf '%s\n' "$probe" | sed -n "s/^$1=//p" | head -n1; }

[ "$(value PYTHON)" = "True" ] || die "$host has no Python 3.8 or newer (python3)."
if [ -z "$bind" ]; then
  bind="$(value TAILSCALE)"
  [ -n "$bind" ] || die "$host has no Tailscale address (tailscale ip -4 found none), so the phone could not reach the relay from away. Install Tailscale on it and run this again, or choose an address yourself with --bind."
fi
if [ -z "$broadcast" ]; then
  broadcast="$(value BROADCAST)"
  [ -n "$broadcast" ] || die "could not find the network's broadcast address on $host; give it with --broadcast (for example 192.168.0.255)."
fi
if [ "$(value LINGER)" != "yes" ]; then
  echo "Turning on lingering for your user on $host, so the relay runs without anyone signed in..."
  ssh "$host" 'loginctl enable-linger "$USER"' 2>/dev/null \
    || die "turning on lingering on $host needs an administrator there: sudo loginctl enable-linger \$USER. Do that, then run this again."
fi

# ---- install ----
mac_list="$(printf '"%s", ' "${macs[@]}")"
config="$(printf '{\n  "bind": "%s",\n  "port": %s,\n  "secret": "%s",\n  "macs": [%s],\n  "addresses": ["255.255.255.255", "%s"],\n  "ports": [%s]\n}\n' \
  "$bind" "$port" "$secret" "${mac_list%, }" "$broadcast" "$ports")"

echo "Installing on $host..."
url="http://$bind:$port"
b64() { base64 < "$1" | tr -d '\n'; }
# Everything goes in one ssh session, on its input: fewer connections to drop, and the secret never
# appears on a command line there.
script="$(cat <<EOS
set -e
dir=~/.local/share/switchyard-wake-relay
mkdir -p "\$dir" ~/.config/systemd/user
chmod 700 "\$dir"
echo '$(b64 "$here/relay.py")' | base64 -d > "\$dir/relay.py"
echo '$(printf '%s' "$config" | base64 | tr -d '\n')' | (umask 077 && base64 -d > "\$dir/relay.json")
echo '$(b64 "$here/switchyard-wake-relay.service")' | base64 -d > ~/.config/systemd/user/switchyard-wake-relay.service
$user_systemctl daemon-reload
$user_systemctl enable switchyard-wake-relay.service >/dev/null 2>&1
$user_systemctl restart switchyard-wake-relay.service
for i in 1 2 3 4 5 6 7 8 9 10; do
  python3 -c 'import sys, urllib.request; urllib.request.urlopen(sys.argv[1], timeout=2)' '$url/health' 2>/dev/null && exit 0
  sleep 1
done
$user_systemctl status switchyard-wake-relay.service --no-pager -n 20 || true
exit 3
EOS
)"
if ! printf '%s\n' "$script" | ssh "$host" 'bash -s'; then
  die "the relay did not start on $host (its log is above, if it got that far)."
fi

if [ "$save" = 1 ]; then
  home="${SWITCHYARD_HOME:-$HOME/.switchyard}"
  mkdir -p "$home"
  (umask 077 && printf '{\n  "relay_url": "%s",\n  "relay_secret": "%s"\n}\n' "$url" "$secret" > "$home/wake.json")
  saved="Saved in $home/wake.json; phones copy it the next time they reach Switchyard."
else
  saved="Enter it in Switchyard: Settings, Phone, Wake relay."
fi

cat <<EOF

The wake relay runs on $host at $url
  wakes:   ${macs[*]}
  sends:   255.255.255.255 and $broadcast, ports $ports
  secret:  $secret
$saved
Its log: ssh $host journalctl --user -u switchyard-wake-relay -f
Remove:  bash tools/wake-relay/install.sh $host --remove
EOF
