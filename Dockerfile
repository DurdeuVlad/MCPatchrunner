FROM node:24.11.1-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.web.json ./
COPY src src
COPY web web
COPY scripts scripts
RUN npm run build && npm run build:web && npm prune --omit=dev

FROM node:24.11.1-alpine
ENV NODE_ENV=production DASHBOARD_DB=/data/state.db DASHBOARD_HOST=0.0.0.0 DASHBOARD_PORT=8080 DASHBOARD_ACCEPT_REMOTE=1 DASHBOARD_STATIC_DIR=/app/web-dist
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/web-dist web-dist
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/dashboard-cli.js", "serve"]
