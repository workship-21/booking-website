FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY src ./src
COPY public ./public
RUN mkdir -p /var/data && chown node:node /var/data
USER node
ENV DB_FILE=/var/data/app.db
EXPOSE 3000
HEALTHCHECK CMD wget -qO- http://localhost:${PORT:-3000}/healthz || exit 1
CMD ["node", "--no-warnings=ExperimentalWarning", "src/server.js"]
