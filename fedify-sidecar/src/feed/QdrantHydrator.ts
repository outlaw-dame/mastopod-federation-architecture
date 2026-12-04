import { SearchHydrator } from "./OpenSearchHydrator.js";
import { QdrantDocumentStore, type QdrantDocumentStoreConfig } from "./QdrantDocumentStore.js";
import type { FeedMediaLinker } from "./FeedMediaLinker.js";

export class QdrantHydrator extends SearchHydrator {
  constructor(config: QdrantDocumentStoreConfig, mediaLinker?: FeedMediaLinker) {
    super(new QdrantDocumentStore(config), mediaLinker);
  }
}