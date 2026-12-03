FROM node:22-slim
ENV HUSKY=0 NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# next.config.ts reads SUPABASE_URL at build time (image remotePatterns)
ARG SUPABASE_URL
ENV SUPABASE_URL=$SUPABASE_URL
# Low-memory build (shared server): fewer compiler threads and page workers
RUN NODE_OPTIONS=--max-old-space-size=1536 TOKIO_WORKER_THREADS=2 RAYON_NUM_THREADS=2 BUILD_CPUS=2 npm run build
ENV NODE_ENV=production
EXPOSE 3002
CMD ["npm", "start"]
