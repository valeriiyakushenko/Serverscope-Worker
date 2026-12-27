# Build stage: a type error or a failing test stops the image here
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY test-reference ./test-reference
RUN npm test && find dist -name '*.test.js' -delete

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN mkdir logs && chown node:node logs
USER node
CMD ["node", "dist/index.js"]
