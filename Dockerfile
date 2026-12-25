FROM node:26-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js index.html ./
USER node
EXPOSE 3000
CMD ["node", "server.js"]
