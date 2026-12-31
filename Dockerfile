FROM node:24-slim AS builder
WORKDIR /app
COPY package.json package-lock.json pnpm-workspace.yaml tsconfig.base.json tsconfig.build.json ./
COPY packages/protocol/package.json ./packages/protocol/package.json
COPY packages/hub/package.json ./packages/hub/package.json
COPY packages/node/package.json ./packages/node/package.json
COPY packages/web/package.json ./packages/web/package.json
COPY packages/drivers/driver-codex/package.json ./packages/drivers/driver-codex/package.json
COPY packages/drivers/driver-claude/package.json ./packages/drivers/driver-claude/package.json
COPY packages/drivers/driver-antigravity/package.json ./packages/drivers/driver-antigravity/package.json
COPY packages/drivers/driver-dsh/package.json ./packages/drivers/driver-dsh/package.json
COPY packages/drivers/driver-external-sock/package.json ./packages/drivers/driver-external-sock/package.json
COPY packages/drivers/driver-builtin/package.json ./packages/drivers/driver-builtin/package.json
COPY integrations/dsh-cordis-plugin/package.json ./integrations/dsh-cordis-plugin/package.json
RUN npm ci --no-audit --no-fund --fetch-retries=5 --fetch-retry-mintimeout=2000
COPY packages ./packages
COPY integrations ./integrations
RUN npm run build && \
    tar -czf /app/client-bundle.tar.gz \
      package.json package-lock.json \
      packages/protocol/package.json packages/protocol/dist \
      packages/node/package.json packages/node/dist \
      packages/drivers/driver-codex/package.json packages/drivers/driver-codex/dist \
      packages/drivers/driver-claude/package.json packages/drivers/driver-claude/dist \
      packages/drivers/driver-antigravity/package.json packages/drivers/driver-antigravity/dist \
      packages/drivers/driver-dsh/package.json packages/drivers/driver-dsh/dist \
      packages/drivers/driver-external-sock/package.json packages/drivers/driver-external-sock/dist \
      packages/drivers/driver-builtin/package.json packages/drivers/driver-builtin/dist \
      integrations/dsh-cordis-plugin/package.json integrations/dsh-cordis-plugin/dist

FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv espeak-ng libgomp1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY packages/hub/voice ./packages/hub/voice
RUN python3 -m venv /opt/voice && /opt/voice/bin/pip install --no-cache-dir -r packages/hub/voice/requirements.txt
ENV NODE_ENV=production DVA_VOICE_PYTHON=/opt/voice/bin/python HF_HOME=/data/voice-cache
COPY --from=builder /app/package.json /app/package-lock.json /app/client-bundle.tar.gz ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/hub/package.json ./packages/hub/package.json
COPY --from=builder /app/packages/hub/dist ./packages/hub/dist
COPY --from=builder /app/packages/web/dist ./packages/web/dist
COPY deploy/hh-server/agy-hub-proxy.py ./deploy/hh-server/agy-hub-proxy.py
RUN chmod +x ./deploy/hh-server/agy-hub-proxy.py

VOLUME ["/data"]
EXPOSE 18800
CMD ["node", "packages/hub/dist/cli.js", "start", "--config", "/data/hub.config.yaml"]
