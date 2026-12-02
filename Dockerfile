FROM node:22-slim
ENV HUSKY=0 NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# next.config.ts reads SUPABASE_URL at build time (image remotePatterns)
ARG SUPABASE_URL
ENV SUPABASE_URL=$SUPABASE_URL
RUN NODE_OPTIONS=--max-old-space-size=2048 npm run build
ENV NODE_ENV=production
EXPOSE 3002
CMD ["npm", "start"]
