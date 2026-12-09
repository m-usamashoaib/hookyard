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
CMD ["node", "src/main.ts"]
