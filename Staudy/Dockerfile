FROM ubuntu:24.04 AS app
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates curl mysql-client-8.0 python3-venv tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/staudy/originals \
    && chown -R 10001:10001 /var/lib/staudy \
    && python3 -m venv /opt/staudy-venv
ENV PATH="/opt/staudy-venv/bin:$PATH" PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /opt/staudy
COPY backend/requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip pip install -r requirements.txt
COPY backend/staudy ./staudy
COPY backend/migrations ./migrations
USER 10001:10001
ENTRYPOINT ["python", "-m", "staudy"]
CMD ["serve"]

FROM node:24-bookworm-slim AS web-build
WORKDIR /src
COPY Total-frontend/frontend/package.json Total-frontend/frontend/package-lock.json ./
RUN --mount=type=cache,id=staudy-npm,target=/root/.npm \
    npm ci --prefer-offline --fetch-retries=4 --no-audit --no-fund
COPY Total-frontend/frontend/index.html Total-frontend/frontend/tsconfig.json Total-frontend/frontend/vite.config.ts ./
COPY Total-frontend/frontend/src ./src
RUN npm run build

FROM caddy:2-alpine AS proxy
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=web-build /src/dist /srv

