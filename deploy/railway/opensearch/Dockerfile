FROM golang:1.25.5-alpine AS initializer
WORKDIR /src
COPY volume-init.go .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /volume-init volume-init.go

FROM opensearchproject/opensearch:3.10.1
USER root
COPY --from=initializer --chmod=0755 /volume-init /usr/local/bin/papel-opensearch-entrypoint
COPY --chmod=0755 papel-security.sh /usr/local/bin/papel-opensearch-security
COPY --chmod=0644 roles-candidate.yml /usr/share/opensearch/papel-security/roles.yml
COPY --chmod=0644 roles-mapping-candidate.yml /usr/share/opensearch/papel-security/roles_mapping.yml
RUN chmod 0755 /usr/share/opensearch/papel-security
WORKDIR /usr/share/opensearch
ENTRYPOINT ["/usr/local/bin/papel-opensearch-entrypoint"]
