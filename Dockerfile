# Bob Shell (@ibm/bob) requires Node >= 22.15, so this image uses Node 22 rather than the Node 20 buildpack.
FROM node:22-slim

# Bob Shell is used only when RESEARCH_LLM=bob; with it unset the API runs on watsonx alone.
RUN npm install -g --registry=https://registry.npmjs.org/ @ibm/bob \
 && npm cache clean --force

WORKDIR /app
# Runtime dependencies for document uploads (unpdf, mammoth, jszip).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .

ENV NODE_ENV=production PORT=8080
# Bob writes its config and session data under HOME.
USER node
EXPOSE 8080
CMD ["node", "server.js"]
