# The public broker for the opt-in direct firehose: holds only public.<stream>.v1
# topics, written by the sidecar. Every Kafka listener requires SASL/SCRAM, the
# public one also TLS, and ACLs decide what each account may read.
FROM docker.redpanda.com/redpandadata/redpanda:v26.3.2@sha256:ba4172f2ca0b196344b96a41e0ce557ddd3fab46523b0724df313ab87886ecdd
COPY --chmod=0755 start.sh /usr/local/bin/papel-public-broker
ENTRYPOINT ["/usr/local/bin/papel-public-broker"]
