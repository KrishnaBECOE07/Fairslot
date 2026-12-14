FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && node -e "require('pg')"

FROM node:22-bookworm-slim
ARG FAIRSLOT_BUILD_SHA=local
LABEL org.opencontainers.image.revision=$FAIRSLOT_BUILD_SHA
ENV FAIRSLOT_BUILD_SHA=$FAIRSLOT_BUILD_SHA NODE_ENV=production FAIRSLOT_HOST=0.0.0.0
WORKDIR /app
RUN mkdir -p /setup/state /setup/database /setup/coordinator /setup/monitor /setup/grafana \
      /setup/worker-1 /setup/worker-2 /setup/worker-3 /app/data \
    && chown -R node:node /setup /app/data
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY web ./web
COPY examples/report-handlers.js ./examples/
COPY deploy/init.js deploy/check.js ./deploy/
USER node
EXPOSE 4317
CMD ["node", "src/server.js"]
