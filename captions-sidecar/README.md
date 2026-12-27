# Captions sidecar

Makes a first version of a clip's captions from its sound. The author checks and changes them before they are posted.
It runs on processors only, holds its models in the image, and sends nothing to any other server.

## API

For the media pipeline alone, on the private network. Every route but `GET /health` wants `Authorization: Bearer $CAPTIONS_TOKEN`.

- `POST /v1/captions?language=pt`: the body is the sound as 16 kHz mono 16-bit samples. `language` may be left out: the
  service then tells it from the speech. Answers 202 with the job, or 503 with `Retry-After` when too many clips wait.
- `GET /v1/captions/{id}`: `status`, `progress`, and once done `language`, `model` and `vtt`.

## Settings

| Name | Usual | |
| --- | --- | --- |
| `CAPTIONS_TOKEN` | none | At least 16 characters; the service doesn't start without it |
| `CAPTIONS_THREADS` | 2 | Threads for the clip being read |
| `CAPTIONS_MAX_MINUTES` | 120 | The longest clip taken |
| `CAPTIONS_MAX_WAITING` | 50 | Clips that may wait their turn |
| `CAPTIONS_KEEP_MINUTES` | 30 | How long finished captions are kept |
| `PORT` | 8790 | |

Clips are read one at a time, each in its own process, so the models' memory is given back after each one.

## Models

- **Parakeet TDT 0.6b v3** by NVIDIA, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), as converted for sherpa-onnx.
- **Whisper large-v3-turbo** and **base** (which only tells the language) by OpenAI, MIT.
- **Silero VAD**, MIT. The runtime is **sherpa-onnx**, Apache 2.0.

`models.json` pins every file by its SHA-256.

## Which model reads which language

Measured on December 27, 2026 on GitHub's 4-core runners with 2 threads: words wrong out of 100, on recordings of
FLEURS joined to clips of about two minutes. Lower is better; punctuation and capitals are not counted.

| Language | Parakeet | Whisper | Used |
| --- | --- | --- | --- |
| Finnish | 11 | 9 | Parakeet, five times cheaper |
| Hungarian | 12 | 12 | Parakeet |
| Ukrainian | 14 | 18 | Parakeet |
| Lithuanian | 26 | 35 | Parakeet |
| Swedish | 21 | 14 | Whisper |
| Danish | 26 | 13 | Whisper |
| Estonian | 25 | 20 | Whisper |
| Slovenian | 33 | 27 | Whisper |
| Latvian | 33 | 20 | Whisper |
| Greek | 35 | 28 | Whisper |

Parakeet alone: Spanish 5, English, German and Polish 6, Italian 6, Portuguese and Dutch 7 to 8, French 9 (single recordings);
Czech 8, Bulgarian 11, Russian 13, Slovak 16, Croatian and Romanian 18, Maltese 33.
Whisper alone: Japanese 4, Turkish 9, Arabic 16, Hindi 61.

Greek, Maltese, Lithuanian, Slovenian and Hindi need the most correcting.

| | Parakeet | Whisper |
| --- | --- | --- |
| Processor time for a second of sound | 0.17 to 0.21 s | 0.5 to 1.1 s |
| Memory while it reads | 1.2 GB | 2.2 to 2.5 GB |
