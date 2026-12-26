FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# git clones repos for REPO builds; docker-cli talks to the host daemon via the
# mounted /var/run/docker.sock (the socket's group must be added, see compose group_add).
RUN apk add --no-cache git docker-cli docker-cli-buildx

# Install dependencies (tsx is needed at runtime, so dev deps are kept).
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" npm ci --include=dev && npm cache clean --force

# Generate the Prisma client. prisma.config.ts reads DATABASE_URL, so a
# placeholder is supplied for this build step only.
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" npx prisma generate

COPY src ./src

RUN chown -R node:node /app
USER node

EXPOSE 5000

CMD ["sh", "-c", "npx prisma migrate deploy && npm start"]
