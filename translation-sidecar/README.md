# Translation service

[Hy-MT3](https://huggingface.co/tencent/Hy-MT3-1.8B) 1.8B, Tencent's open translation model (Apache 2.0), on
[llama.cpp](https://github.com/ggml-org/llama.cpp)'s server (MIT). The Pod backend asks it first and LibreTranslate when
it can't (activity-pods, `TRANSLATION_SERVICE=hymt`). Keep it on the private network: nothing else needs it.

| Variable | |
| --- | --- |
| `LLAMA_API_KEY` | Required, 16 characters or more. The Pod backend has the same one as `HYMT_API_KEY` |
| `PORT` | 8080 unless set |
| `THREADS` | 4 unless set: fewer than the processors the container may use. 8 on 8 processors was some five times slower than 4 |
| `SLEEP_AFTER_SECONDS` | 1800 unless set. Without work for this long it lets go of the model. Reading it again took 20 seconds on Railway, so the Pod backend wakes it when someone opens an app, and uses LibreTranslate until then |

`GET /health` needs no key and doesn't wake the model. Texts are not logged. The image holds the model (1.35 GB), pinned
by revision and checksum, and the server, pinned by digest: to change either, change both values in the `Dockerfile`.

Two texts are done at once. It needs some 2 GB of memory while awake. `tests/image.ts` tries the image as it is deployed.
