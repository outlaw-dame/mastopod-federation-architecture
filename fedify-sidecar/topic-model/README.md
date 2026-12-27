# Topic model

Sorts posts and hashtags on Explore into Paper's categories when no hashtag says which one they
belong to. The sidecar starts it (`src/discovery/TopicModel.ts`) when `DISCOVERY_TOPIC_MODEL=true`.

The same process tells whether a post with a filtered word is sexual (`src/content-terms/TermSense.ts`),
for the words an operator lists in `CONTENT_TERMS_BY_USE`. It then runs whenever such posts come in.

It also compares headlines, so articles of different sites about the same event are shown together
(`src/discovery/SameStory.ts`, which says how that was measured).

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
tell, so the model reads the post around it. A post counts as sexual from a chance of `cut`.

It was taught on 26 December 2026 from 6,126 public posts of both networks that held one of about 60
words with a sexual and an everyday sense. Three sources gave the answers to learn from:

- **Gemma 4 E4B**, a larger open model, read every post.
- **Qwen3.5-4B**, from another maker, read the posts the first one was unsure of, and those the labelers
  saw otherwise.
- **The labelers the sidecar reads by default.** Bluesky's marks adult pictures, nearly always by machine,
  and says nothing of words alone. Blacksky's people mark far fewer posts by hand. A post either of them
  marked `porn` or `sexual` counts as sexual; `nudity` means non-sexual nudity and doesn't.

Left out before anything read them: posts that mention a minor, posts taken down, and accounts that ask
not to be used by AI or not to be indexed. No post was kept.

Scored on 1,227 newer posts, on which both judges agree, against the classifier it replaces:

| | Sexual posts found | Everyday posts taken for sexual |
| --- | --- | --- |
| Before (`cut` 0.913) | 713 of 845 (84%) | 7 of 382 (1.8%) |
| **Now (`cut` 0.79)** | **758 of 845 (90%)** | **6 of 382 (1.6%)** |

Both rank posts equally well (AUC 0.987), so the gain is in where the line is drawn. A third of the posts
taught it as much as all of them: more of the same won't help, a better model or the picture would.
By word it is weakest at "furry", "incest" and "futa", where it misses about half of the few sexual posts.

To make it again, take the scripts and the workflow from commit
[bcbc0296](https://github.com/outlaw-dame/mastopod-federation-architecture/tree/bcbc02962996b8283dc3b2e1ae74a5f26b81f35b/fedify-sidecar/scripts/term-sense)
(teaching) and
[8150bb2d](https://github.com/outlaw-dame/mastopod-federation-architecture/tree/8150bb2d01f657a911d830c5000f8aaeb2e11fec/fedify-sidecar/scripts/term-sense)
(the comparison).
