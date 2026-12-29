FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production STATE_DIR=/data
# A named volume mounted at /data takes this ownership when first created.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
CMD ["node", "src/index.mjs"]
