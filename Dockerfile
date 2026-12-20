FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY tg_bot ./tg_bot
COPY cli ./cli
COPY mock_site ./mock_site
COPY .env.example ./

RUN mkdir -p /app/data /app/logs \
  && chown -R node:node /app

USER node

EXPOSE 8787

CMD ["npm", "run", "mock:site"]
