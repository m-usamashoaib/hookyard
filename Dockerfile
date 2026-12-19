# Node runs the TypeScript directly (it strips the types), so there is no build step.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY web ./web
COPY db ./db
COPY scripts/migrate.ts scripts/migrations.ts ./scripts/
USER node
EXPOSE 8080
# Migrations run on every start: they take a lock and skip what's already applied,
# so several instances starting at once is fine.
CMD ["sh", "-c", "node scripts/migrate.ts && exec node src/main.ts"]
