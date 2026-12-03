import sharp from 'sharp';

/**
 * sharp with only the image decoders this pipeline accepts.
 *
 * libvips sniffs the input itself, whatever MIME type was checked earlier, so
 * a file that slips past type detection could otherwise reach the SVG, TIFF
 * or native VIPS decoders. Those are switched off process-wide; JPEG, PNG,
 * WebP, GIF and AVIF (HEIF) stay on. Every module that decodes untrusted
 * images imports sharp from here.
 */
sharp.block({
  operation: ['VipsForeignLoadSvg', 'VipsForeignLoadTiff', 'VipsForeignLoadVips', 'VipsForeignLoadRaw']
});

// Bounded memory for libvips' operation cache; no cached open files.
sharp.cache({ memory: 64, files: 0, items: 100 });

export default sharp;
