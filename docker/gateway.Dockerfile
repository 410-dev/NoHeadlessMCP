# NoHeadless gateway: exposes browsers linked from native hosts over HTTP (MCP + JSON-RPC) with API-key auth.
FROM node:24-alpine AS build
WORKDIR /src
RUN npm i -g pnpm@12 >/dev/null 2>&1
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json ./
COPY packages/protocol packages/protocol
COPY packages/host packages/host
RUN pnpm install --frozen-lockfile --filter @nohead/host... && pnpm --filter @nohead/host build

FROM node:24-alpine
ENV NOHEAD_DATA=/data NODE_ENV=production
RUN mkdir -p /data /app && chown node:node /data
COPY --from=build /src/packages/host/dist/nohead.mjs /app/nohead.mjs
USER node
VOLUME ["/data"]
EXPOSE 7333 7334 7335
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:7333/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "/app/nohead.mjs", "gateway"]
CMD ["serve"]
