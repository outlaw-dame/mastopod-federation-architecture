import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleLocalMediaDelivery } from './localMediaDelivery';
import { handleCaptions } from './captions';
import { handleInternalBlobs } from './internalBlobs';
import { handleMediaOwners } from './mediaOwners';
import { handleStorageUsage } from './storageUsage';
import { handleRemoteMediaInternal, handleRemoteMediaProxy } from '../remote/remoteMediaProxy';

/**
 * Media routes, in the order the server tries them. The remote proxy lives
 * under /media/proxy/ and must come before the generic /media/* handler,
 * which would otherwise answer every proxy link with 404.
 */
export async function handleMediaRoutes(request: IncomingMessage, response: ServerResponse<IncomingMessage>): Promise<boolean> {
  if (await handleRemoteMediaProxy(request, response)) return true;
  if (await handleLocalMediaDelivery(request, response)) return true;
  if (await handleInternalBlobs(request, response)) return true;
  if (await handleCaptions(request, response)) return true;
  if (await handleRemoteMediaInternal(request, response)) return true;
  if (await handleStorageUsage(request, response)) return true;
  if (await handleMediaOwners(request, response)) return true;
  return false;
}
