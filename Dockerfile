FROM node:25-alpine

ARG XDB_V4_URL=""
ARG XDB_V6_URL=""

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY scripts ./scripts
COPY data/.gitkeep ./data/.gitkeep

RUN XDB_V4_URL="${XDB_V4_URL}" XDB_V6_URL="${XDB_V6_URL}" node scripts/sync-xdb.mjs \
  && chown -R node:node /app/data

USER node

ENV HOST=0.0.0.0 \
    PORT=18081 \
    XDB_CACHE_POLICY=content \
    XDB_AUTO_UPDATE=true \
    IPSB_ENABLED=true \
    IPSB_MODE=auto

EXPOSE 18081

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 18081) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.mjs"]
