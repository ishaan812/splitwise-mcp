FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig*.json ./
COPY packages ./packages
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production HOME=/data SPLITWISE_MCP_HOST=0.0.0.0 SPLITWISE_MCP_PORT=3217
COPY --from=build /app /app
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3217
CMD ["node", "packages/mcp/dist/main.js", "--http"]
