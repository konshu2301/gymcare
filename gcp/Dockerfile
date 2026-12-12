FROM node:22-slim
WORKDIR /app
COPY gcp/package.json gcp/package-lock.json ./
RUN npm ci --omit=dev
COPY gcp-api.js ./
CMD ["node", "gcp-api.js"]
