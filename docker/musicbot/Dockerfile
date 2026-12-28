# Musikbot fuer Raspberry Pi 4B und 5 (arm64), laeuft auch auf amd64.
FROM node:22-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl ffmpeg \
      pulseaudio pulseaudio-utils \
      xvfb x11vnc novnc websockify \
      python3-venv fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

# Google Chrome statt Chromium: bringt das Widevine-Modul mit, ohne das
# Nintendo Music nichts abspielt (Fehler 9012-5401).
RUN arch="$(dpkg --print-architecture)" \
 && curl -fsSL -o /tmp/chrome.deb \
      "https://dl.google.com/linux/direct/google-chrome-stable_current_${arch}.deb" \
 && apt-get update \
 && apt-get install -y --no-install-recommends /tmp/chrome.deb \
 && rm -rf /tmp/chrome.deb /var/lib/apt/lists/* \
 && test -d /opt/google/chrome/WidevineCdm

WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: ffmpeg-static wuerde sonst ein zweites FFmpeg laden.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# YouTube aendert sich oft. Nur yt-dlp aktualisieren:
#   docker compose build --build-arg YTDLP_REFRESH=$(date +%F) musicbot
ARG YTDLP_REFRESH=1
RUN echo "yt-dlp-Stand: ${YTDLP_REFRESH}" \
 && python3 -m venv /opt/yt-dlp \
 && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]" \
 && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp

COPY *.js ./
COPY docker/musicbot/entrypoint.sh /usr/local/bin/entrypoint.sh

ENV NODE_ENV=production \
    DATA_DIR=/data \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/tmp/runtime \
    PULSE_SERVER=unix:/tmp/runtime/pulse/native

RUN mkdir -p /data /tmp/.X11-unix && chown node:node /data && chmod 1777 /tmp/.X11-unix
VOLUME /data
USER node
ENTRYPOINT ["bash", "/usr/local/bin/entrypoint.sh"]
CMD ["bot"]
