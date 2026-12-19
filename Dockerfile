FROM node:22-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
# A headless Chromium for checking supply house websites (about 200 MB; needs the Standard plan's memory to run).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN node node_modules/playwright/cli.js install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
# Mount a persistent disk at /app/data so the database and photos survive restarts.
ENV DATABASE_PATH=/app/data/partsbot.db MEDIA_DIR=/app/data/media
EXPOSE 3000
CMD ["node", "dist/index.js"]
