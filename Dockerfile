FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY public ./public
COPY server ./server
ENV DATA_DIR=/data PORT=3000 TRUST_PROXY=1
VOLUME ["/data"]
EXPOSE 3000
USER node
CMD ["node", "server/server.js"]
