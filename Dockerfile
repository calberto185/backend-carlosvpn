FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
# Carpeta de la sesión del bot de WhatsApp (volumen wa_session): del usuario node para que pueda escribirla.
RUN mkdir -p /data/wa_session && chown node:node /data/wa_session
ENV NODE_ENV=production
EXPOSE 3000
USER node
CMD ["node", "src/server.js"]
