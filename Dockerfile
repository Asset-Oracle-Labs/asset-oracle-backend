# Always-on bot image (the Render bot service, or any server). Build once, then the bot starts instantly.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY config ./config
# Fonts and the logo for the main channel's picture cards.
COPY assets ./assets
USER node
CMD ["node", "dist/workers/botSupervisor.js"]
