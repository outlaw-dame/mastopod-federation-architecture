# Topic model

Sorts posts and hashtags on Explore into Paper's categories when no hashtag says which one they
belong to. The sidecar starts it (`src/discovery/TopicModel.ts`) when `DISCOVERY_TOPIC_MODEL=true`.

The same process tells whether a post with a filtered word is sexual (`src/content-terms/TermSense.ts`),
for the words an operator lists in `CONTENT_TERMS_BY_USE`. It then runs whenever such posts come in.

- **Model:** [EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2) (Apache 2.0), as
  [converted to ONNX](https://huggingface.co/onnx-community/embeddinggemma-2-ONNX). 4-bit weights, one
  processor thread. The picture part is only loaded when pictures are read; the sound part never. `model.json` pins the revision and the digests of its files.
- **Classifier:** `classifier.json`, a logistic regression on the model's vectors: one row of 768
  weights and an offset per category, as 16-bit integers times `scale`. `picture-classifier.json` is
  the same for posts read together with their first picture.
- **Pictures:** `DISCOVERY_TOPIC_PICTURES=true` also reads the first picture, or a video's still, of
  posts with fewer than 40 letters that the words didn't place. `measure` does the same work and logs
  its cost ("posts sorted by picture"), and shows none of the answers.
- **Its own package:** the sidecar's older transformers library doesn't know this model, and a
  separate process keeps the model's work and memory away from the sidecar's. The process gets no
  secrets, ends after five minutes without work, and never downloads anything while running: the
  image is built with the model in it (`prefetch.mjs`).

## Making the classifier again

It has to be made again when `CATEGORIES` in `src/discovery/Categories.ts` changes, or the model does.
The branch `claude/topic-model-training` does it in one workflow run: it reads public posts from both
networks for 45 minutes, takes the category their own hashtags name as the answer, cuts the hashtags,
links and mentions out of the text, and logs the weights and totals. Posts stay on that machine.
Posts by one author are never both learned from and scored.
`claude/picture-model-training` does the same for posts with pictures.

## The sense classifier

`sense-classifier.json` answers one question: is this post sexual? A word such as "cock" or "cum" can't
tell, so the model reads the post around it. It has two rows, and `cut` is the chance from which a post
counts as sexual, set so that few other posts do.
