FROM node:20-alpine AS builder

WORKDIR /app

COPY package.json ./
RUN npm install

COPY . .
RUN npx tsc --noEmit || true

FROM node:20-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8787

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 appuser

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY --from=builder /app/src ./src
COPY --from=builder /app/server.ts ./

RUN npm install tsx

USER appuser

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8787/ping || exit 1

CMD ["npx", "tsx", "server.ts"]
