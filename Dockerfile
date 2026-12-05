FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY config.example.yml LICENSE ./
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 8380
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s \
  CMD wget -q -O /dev/null http://127.0.0.1:8380/healthz || exit 1
CMD ["node", "src/cli.js", "--config", "/app/config.yml"]
