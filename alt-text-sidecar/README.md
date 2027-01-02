# Alt text service

[Qwen3.5](https://huggingface.co/Qwen/Qwen3.5-2B) 2B, an open model that sees pictures (Apache 2.0), on
[llama.cpp](https://github.com/ggml-org/llama.cpp)'s server (MIT). The Pod backend asks it for a first version of a
picture's or a video's alt text when its author taps for one (activity-pods, `ALT_TEXT_SERVICE=own`). Keep it on the
private network: nothing else needs it.

| Variable | |
| --- | --- |
| `LLAMA_API_KEY` | Required, 16 characters or more. The Pod backend has the same one as `ALT_TEXT_API_KEY` |
| `PORT` | 8080 unless set |
| `THREADS` | 4 unless set: fewer than the processors the container may use |
| `SLEEP_AFTER_SECONDS` | 600 unless set. Without work for this long it lets go of the model. The Pod backend wakes it when an author opens the alt text of a file |

`GET /health` needs no key and doesn't wake the model. Pictures and answers are not logged. The image holds the model and
its eyes (1.95 GB), pinned by revision and checksum, and the server, pinned by digest: to change one, change both of its
values in the `Dockerfile`.

One description is written at a time. It needs some 2.5 GB of memory while awake. `tests/image.ts` tries the image as it
is deployed.

Ask it for English. It is good at that, but it got Arabic and Hindi wrong and turned a bicycle into a cyclist in Spanish
and German, so the Pod backend has other languages translated afterwards by its translation service.

## Why this model

Tried on 28 public pictures (16 photos, 12 with words in them) on four processors, January 2, 2027, and read beside what people had
written about them.

| Model | Half were done in | Most memory | |
| --- | --- | --- | --- |
| Qwen3.5 2B | 10 s | 3.7 GB, 2.4 GB as set up here | Found the most, and read words best |
| Gemma 4 E2B | 3 s | 5.1 GB | Missed things people would name first, and misread words |
| Qwen3-VL 2B | 17 s | 4.0 GB | As good on photos, but it adds moods and names |
| MiniCPM-V 4.7 1B | 13 s | 3.5 GB | Vaguer |
| LFM3-VL 2B | 11 s | 2.1 GB | Good, but its licence isn't open source |
| Florence-2 large with RapidOCR | 17 s | 5.2 GB | Lists objects; words come apart |

Smaller copies are quicker: a side of 640 took 13 s and one of 512 took 9 s on a slower machine, but at 512 it read fewer
words. Four moments of a video took 17 s at a side of 448, and 33 s at 640 for the same answer.
