FROM node:22-trixie-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY *.js ./
ENV NODE_ENV=production PORT=8080 ACCOUNTS_FILE=/config/accounts.json
USER node
HEALTHCHECK --interval=60s --timeout=10s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]
