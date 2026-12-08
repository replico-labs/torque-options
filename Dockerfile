# Torque services (pricer, settler, keeper): one image, the command picks the service.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
COPY deploy/devnet.json ./deploy/devnet.json
ENV NODE_ENV=production
# Keys are mounted read-only at /root/.config/torque-keys at run time, never baked in.
CMD ["node", "scripts/pricer.mjs"]
