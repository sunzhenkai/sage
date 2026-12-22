FROM node:24.14.0-bookworm-slim AS build

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json eslint.config.js ./
COPY packages ./packages
COPY apps ./apps
COPY examples ./examples
COPY spikes ./spikes
COPY scripts ./scripts
COPY vendor ./vendor
RUN pnpm install --frozen-lockfile
RUN pnpm exec tsc -b --pretty false

FROM node:24.14.0-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=development
WORKDIR /workspace
COPY --from=build /workspace ./

FROM runtime AS agent-api
CMD ["node", "apps/agent-api/dist/runtime.js"]

FROM runtime AS agent-worker
CMD ["node", "apps/agent-worker/dist/runtime.js"]

FROM runtime AS agent-worker-kimi
ARG KIMI_VERSION=2.10.2
ARG KIMI_DATASOURCE_VERSION=3.5.1
ARG KIMI_DATASOURCE_URL=https://kimi-for-coding-plugins.tos-cn-beijing.volces.com/plugins/kimi-datasource/3.5.1/02abe5
ARG KIMI_DATASOURCE_SHA256=02abe5387c95dbea4aed97995034c7d6ec24eacc38a28dc6b3b80cc3aa3d48a2
ENV KIMI_CODE_HOME=/var/lib/sage-kimi
ENV KIMI_DATASOURCE_PLUGIN_DIR=/opt/kimi-plugins/kimi-datasource
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl jq python3 \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p "${KIMI_CODE_HOME}" "${KIMI_DATASOURCE_PLUGIN_DIR}" /usr/local/lib/sage \
  && curl -fsSL https://code.kimi.com/kimi-code/install.sh \
    | KIMI_VERSION="${KIMI_VERSION}" KIMI_INSTALL_DIR=/usr/local KIMI_CODE_HOME="${KIMI_CODE_HOME}" KIMI_NO_MODIFY_PATH=1 bash \
  && curl -fsSL "${KIMI_DATASOURCE_URL}" -o /tmp/kimi-datasource.zip \
  && echo "${KIMI_DATASOURCE_SHA256}  /tmp/kimi-datasource.zip" | sha256sum -c - \
  && python3 -m zipfile -e /tmp/kimi-datasource.zip "${KIMI_DATASOURCE_PLUGIN_DIR}" \
  && rm -f /tmp/kimi-datasource.zip \
  && test -f "${KIMI_DATASOURCE_PLUGIN_DIR}/kimi.plugin.json" \
  && test -f "${KIMI_DATASOURCE_PLUGIN_DIR}/bin/kimi-datasource.mjs" \
  && install -m 0644 /workspace/scripts/prepare-kimi-home.mjs /usr/local/lib/sage/prepare-kimi-home.mjs \
  && install -m 0755 /workspace/scripts/kimi-acp-entrypoint.sh /usr/local/bin/kimi-acp-entrypoint \
  && kimi --version
CMD ["node", "apps/agent-worker/dist/runtime.js"]

FROM build AS agent-web-build
RUN pnpm --filter @sage/agent-web build

FROM caddy:2.11.4-alpine AS agent-web
COPY --from=agent-web-build /workspace/apps/agent-web/dist /srv
COPY apps/agent-web/Caddyfile /etc/caddy/Caddyfile

