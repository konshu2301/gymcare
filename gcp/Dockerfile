FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY gcp/package.json gcp/package-lock.json ./
RUN npm ci --omit=dev
COPY gcp/gcp-api.js ./
USER node
CMD ["node", "gcp-api.js"]
