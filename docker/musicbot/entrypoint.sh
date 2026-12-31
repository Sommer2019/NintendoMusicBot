#!/usr/bin/env bash
# Startet virtuellen Bildschirm + Ton und danach den Bot.
#   bot    normaler Betrieb
#   login  Browser per noVNC auf Port 6080 zeigen (einmaliger Nintendo-Login)
set -euo pipefail

mode="${1:-bot}"

if [[ ! -w "$DATA_DIR" ]]; then
  echo "Der Datenordner ist nicht beschreibbar. Auf dem Pi einmal ausfuehren:" >&2
  echo "  sudo chown -R $(id -u):$(id -g) data/musicbot" >&2
  exit 1
fi

# Chrome merkt sich im Profil den Hostnamen. Nach einem neuen Container haelt es
# das Profil sonst fuer "auf einem anderen Computer in Benutzung".
rm -f "$DATA_DIR"/chrome-profile/Singleton{Lock,Cookie,Socket}

mkdir -p "$XDG_RUNTIME_DIR/pulse"
chmod 700 "$XDG_RUNTIME_DIR"
rm -f "/tmp/.X${DISPLAY#:}-lock"

Xvfb "$DISPLAY" -screen 0 1280x720x24 -ac -nolisten tcp &
xvfb=$!

pulseaudio -n --daemonize=no --use-pid-file=no --exit-idle-time=-1 \
  --realtime=no --high-priority=no --log-level=error \
  -L "module-native-protocol-unix socket=$XDG_RUNTIME_DIR/pulse/native" \
  -L "module-null-sink sink_name=ntmusic rate=48000 channels=2" &
pulse=$!

for i in {1..50}; do
  if pactl info >/dev/null 2>&1 && [[ -S "/tmp/.X11-unix/X${DISPLAY#:}" ]]; then
    break
  fi
  if (( i == 50 )); then
    echo "Virtueller Bildschirm oder PulseAudio startet nicht." >&2
    exit 1
  fi
  sleep 0.2
done

case "$mode" in
  bot)
    node index.js &
    ;;
  login)
    x11vnc -display "$DISPLAY" -localhost -forever -shared -nopw -quiet >/dev/null 2>&1 &
    websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
    echo "Browser oeffnen:  http://localhost:6080/vnc.html?autoconnect=1&resize=scale"
    echo "Einloggen, kurz etwas abspielen, dann hier STRG+C."
    # Normales Chrome statt des per Playwright gesteuerten: Eingeloggt wird von
    # Hand. password-store wie bei Playwright, sonst kann der Bot die Cookies
    # nicht entschluesseln.
    google-chrome-stable --user-data-dir="$DATA_DIR/chrome-profile" \
      --password-store=basic --no-sandbox --no-first-run \
      --no-default-browser-check --window-position=0,0 --window-size=1280,720 \
      https://music.nintendo.com/de-DE/ >/dev/null 2>&1 &
    ;;
  *)
    echo "Unbekannter Modus: $mode (bot|login)" >&2
    exit 2
    ;;
esac
app=$!

stopping=0
trap 'stopping=1; kill -TERM "$app" 2>/dev/null || true' TERM INT

# Endet einer der drei Prozesse, endet der Container (Docker startet ihn neu).
code=0
wait -n "$app" "$pulse" "$xvfb" || code=$?
if kill -0 "$app" 2>/dev/null; then
  if (( ! stopping )); then
    echo "Virtueller Bildschirm oder PulseAudio abgestuerzt." >&2
    code=1
    kill -TERM "$app" 2>/dev/null || true
  fi
  # Dem Browser Zeit geben, das Login-Profil sauber zu speichern.
  while kill -0 "$app" 2>/dev/null; do wait "$app" || true; done
fi
(( stopping )) && exit 0
exit "$code"
