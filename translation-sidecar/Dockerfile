# llama.cpp's server with Tencent's Hy-MT3 1.8B (both open: MIT and Apache 2.0), for the Pod backend alone. See README.md.
FROM ghcr.io/ggml-org/llama.cpp@sha256:32ba20005892c83df1b9f609a27b5ccf58aa45e2f7539694a95c7dc971548461
# Baked in: starting the service then needs no other server. The build fails on a file that isn't the pinned one.
ADD --chmod=444 --checksum=sha256:0000000000000000000000000000000000000000000000000000000000000000 \
  https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf /models/hy-mt3-1.8b.gguf
COPY --chmod=555 start.sh /start.sh
ENV LLAMA_CACHE=/tmp HOME=/tmp
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "/start.sh"]
