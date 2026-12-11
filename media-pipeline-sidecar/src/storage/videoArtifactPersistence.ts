import type { MediaVisibility } from '../config/config';
import { buildMediaObjectUrl, mediaObjectLayout } from './mediaObjectLayout';
import { uploadFileToFilebase } from './filebaseClient';
import type { GeneratedVideoStreamingManifest, VideoRenditionResult } from '../processing/video';

export async function persistVideoRenditions(
  sha256: string,
  renditions: VideoRenditionResult,
  visibility: MediaVisibility = 'public'
): Promise<{
  previewUrl?: string;
  thumbnailUrl?: string;
  playbackVariants: Array<{
    label: string;
    url: string;
    mimeType: string;
    width?: number;
    height?: number;
    bitrateKbps?: number;
  }>;
  streamingManifests: Array<{
    protocol: 'hls' | 'dash';
    url: string;
    mimeType: string;
    defaultVariantLabel?: string;
    variants: Array<{
      label: string;
      url: string;
      mimeType: string;
      width?: number;
      height?: number;
      bitrateKbps?: number;
    }>;
  }>;
}> {
  const layout = mediaObjectLayout(sha256, visibility);
  const preview = renditions.previewPath
    ? await uploadFileToFilebase({
        key: layout.preview(),
        filePath: renditions.previewPath,
        contentType: 'image/webp',
        objectClass: 'image-preview'
      })
    : null;
  const thumbnail = renditions.thumbnailPath
    ? await uploadFileToFilebase({
        key: layout.thumbnail(),
        filePath: renditions.thumbnailPath,
        contentType: 'image/webp',
        objectClass: 'image-thumbnail'
      })
    : null;

  const playbackVariants = await Promise.all((renditions.playbackVariants || []).map(async (variant) => {
    const uploaded = await uploadFileToFilebase({
      key: layout.playback(variant.label, variant.mimeType.startsWith('video/webm') ? 'webm' : 'mp4'),
      filePath: variant.filePath,
      contentType: variant.mimeType.split(';')[0]!.trim(),
      objectClass: 'video-playback'
    });

    return {
      label: variant.label,
      url: buildMediaObjectUrl(uploaded.key),
      mimeType: variant.mimeType,
      width: variant.width,
      height: variant.height,
      bitrateKbps: variant.bitrateKbps
    };
  }));

  const streamingManifests = await Promise.all((renditions.streamingManifests || []).map((manifest) => {
    return persistStreamingManifestSet(layout.streamingBase(manifest.storageProtocol ?? manifest.protocol), manifest);
  }));

  return {
    previewUrl: preview ? buildMediaObjectUrl(preview.key) : undefined,
    thumbnailUrl: thumbnail ? buildMediaObjectUrl(thumbnail.key) : undefined,
    playbackVariants,
    streamingManifests
  };
}

async function persistStreamingManifestSet(
  basePrefix: string,
  manifest: GeneratedVideoStreamingManifest
): Promise<{
  protocol: 'hls' | 'dash';
  url: string;
  mimeType: string;
  defaultVariantLabel?: string;
  variants: Array<{
    label: string;
    url: string;
    mimeType: string;
    width?: number;
    height?: number;
    bitrateKbps?: number;
  }>;
}> {
  await Promise.all(manifest.artifactFiles.map((artifact) => uploadFileToFilebase({
    key: `${basePrefix}/${artifact.relativePath}`,
    filePath: artifact.filePath,
    contentType: artifact.contentType,
    objectClass: streamingObjectClassForArtifact(artifact.relativePath, artifact.contentType)
  })));

  return {
    protocol: manifest.protocol,
    url: buildMediaObjectUrl(`${basePrefix}/${manifest.relativePath}`),
    mimeType: manifest.mimeType,
    defaultVariantLabel: manifest.defaultVariantLabel,
    variants: manifest.variants.map((variant) => ({
      label: variant.label,
      url: buildMediaObjectUrl(`${basePrefix}/${variant.relativePath}`),
      mimeType: variant.mimeType,
      width: variant.width,
      height: variant.height,
      bitrateKbps: variant.bitrateKbps
    }))
  };
}

function streamingObjectClassForArtifact(
  relativePath: string,
  contentType: string
): 'streaming-manifest' | 'streaming-segment' {
  if (
    relativePath.endsWith('.m3u8')
    || relativePath.endsWith('.mpd')
    || contentType === 'application/vnd.apple.mpegurl'
    || contentType === 'application/dash+xml'
  ) {
    return 'streaming-manifest';
  }

  return 'streaming-segment';
}
