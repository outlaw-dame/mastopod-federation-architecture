FROM golang:1.25.5-alpine AS initializer
WORKDIR /src
COPY volume-init.go .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /volume-init volume-init.go

FROM opensearchproject/opensearch:3.10.1
USER root
COPY --from=initializer --chmod=0755 /volume-init /usr/local/bin/papel-opensearch-entrypoint
WORKDIR /usr/share/opensearch
ENTRYPOINT ["/usr/local/bin/papel-opensearch-entrypoint"]
