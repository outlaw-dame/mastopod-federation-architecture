# llama.cpp's server with Qwen3.5 2B, which sees pictures (both open: MIT and Apache 2.0), for the Pod backend alone.
# See README.md.
FROM ghcr.io/ggml-org/llama.cpp@sha256:97ba96a1de11d6adfabc751797ad481a32078097ee369770007db538b44e67a4
# Baked in: starting the service then needs no other server. The build fails on a file that isn't the pinned one.
# 555, as the folder it makes gets the same rights.
ADD --chmod=555 --checksum=sha256:aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223 \
  https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf /models/model.gguf
ADD --chmod=555 --checksum=sha256:7035e9cb8d7c6a9681d07eef9a364783e86ea4cd73faab2eabb4f43a101830c7 \
  https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/mmproj-F16.gguf /models/mmproj.gguf
COPY --chmod=555 start.sh /start.sh
ENV LLAMA_CACHE=/tmp HOME=/tmp
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "/start.sh"]
