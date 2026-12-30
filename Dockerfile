FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY lib ./lib
COPY public ./public
# The container is the isolation boundary here, so Chrome's own sandbox is off.
ENV PUBLIC=1 PORT=8080 CHROME_CHANNEL=chromium CHROME_SANDBOX=0
USER pwuser
EXPOSE 8080
CMD ["node", "server.js"]
