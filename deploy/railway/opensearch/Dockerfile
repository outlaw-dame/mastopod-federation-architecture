FROM opensearchproject/opensearch:3.10.1
USER root
# Fail the build if privilege dropping is unavailable. Install only the
# minimal distribution package if the upstream image does not include it.
RUN if ! command -v setpriv >/dev/null 2>&1; then \
      (command -v dnf >/dev/null 2>&1 && dnf -y install util-linux-core && dnf clean all) || \
      (command -v microdnf >/dev/null 2>&1 && microdnf -y install util-linux-core && microdnf clean all); \
    fi && command -v setpriv >/dev/null
COPY --chmod=0755 railway-opensearch-entrypoint.sh /usr/local/bin/papel-opensearch-entrypoint
WORKDIR /usr/share/opensearch
ENTRYPOINT ["/usr/local/bin/papel-opensearch-entrypoint"]
