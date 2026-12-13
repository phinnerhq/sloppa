# syntax=docker/dockerfile:1
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS build
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun ci
COPY . .
ARG SLOPPA_VERSION
RUN CI=true bun run build && mkdir /data

FROM gcr.io/distroless/base-debian12:nonroot
COPY --from=build /app/dist/sloppa /sloppa
COPY --from=build --chown=65532:65532 /data /data
VOLUME /data
ENV HOST=0.0.0.0 PORT=4100 PREVIEW_PORT=4101 DATA_DIR=/data
EXPOSE 4100 4101
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["/sloppa", "healthcheck"]
ENTRYPOINT ["/sloppa", "serve"]
