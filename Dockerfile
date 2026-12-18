FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js daily.js rules.js names.js hide.js index.html drumroll.mp3 og.jpg songs.json songs-he.json songs-rock.json previews.json ./
COPY fonts ./fonts
ARG GIT_SHA=
# the daily challenge keeps its days in /data (mount a folder there so they outlive the container)
RUN mkdir -p /data && chown node /data
ENV PORT=3000 GIT_SHA=$GIT_SHA DATA_DIR=/data
EXPOSE 3000
USER node
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -qO- http://127.0.0.1:3000/ >/dev/null || exit 1
CMD ["node", "server.js"]
