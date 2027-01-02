import type { Dispatcher } from "undici";
import { readCapped } from "../remote-fetch/RemoteFetchService.js";
import { isUnsafeActivityPubTargetError, secureActivityPubRequest } from "../security/activitypub-egress-policy.js";
import type { StoriesToPodDeps } from "./StoriesToPod.js";

/**
 * Fetches a story with its key, through the same egress policy as every other read. A redirect isn't followed, since
 * the key is for this address alone. An address or an answer that can't be used comes out as a 4xx or as no text.
 */
export function storyOriginFetch(userAgent: string, request: typeof secureActivityPubRequest = secureActivityPubRequest): StoriesToPodDeps["fetchOrigin"] {
  return async (url, headers, signal) => {
    let response: Dispatcher.ResponseData;
    try {
      response = await request(url, { method: "GET", headers: { ...headers, "user-agent": userAgent }, headersTimeout: 10_000, bodyTimeout: 10_000, signal });
    } catch (error) {
      if (isUnsafeActivityPubTargetError(error)) return { status: 400, text: async () => "" };
      throw error;
    }
    return {
      status: response.statusCode,
      text: (maxBytes) => readCapped(response.body, maxBytes, signal).catch((error: Error) => {
        if (error.message === "too-large") return "";
        throw error;
      }),
    };
  };
}
