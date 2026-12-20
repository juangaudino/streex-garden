import {
  ImageMagick,
  MagickColors,
  MagickFormat,
  MagickImageInfo,
} from "npm:@imagemagick/magick-wasm@0.0.43";
import {
  encodePhotoRendition,
  initializePhotoRenditionEncoder,
  validatePhotoRendition,
} from "./photo-rendition-image.ts";

Deno.test("photo renditions encode JPEGs at bounded dimensions without upscaling", async () => {
  await initializePhotoRenditionEncoder();
  const source = ImageMagick.read(
    MagickColors.White,
    2400,
    1200,
    (image) => image.write(MagickFormat.Png, (bytes) => bytes.slice()),
  );

  const preview = encodePhotoRendition(source, "preview");
  const display = encodePhotoRendition(source, "display");
  const previewInfo = MagickImageInfo.create(preview.bytes);
  const displayInfo = MagickImageInfo.create(display.bytes);
  const decodedPreview = validatePhotoRendition(preview.bytes, "preview");
  const decodedDisplay = validatePhotoRendition(display.bytes, "display");
  if (
    previewInfo.format !== MagickFormat.Jpeg || preview.width !== 640 ||
    preview.height !== 320 || preview.quality !== 68 ||
    decodedPreview.width !== 640 || decodedPreview.height !== 320
  ) throw new Error("Preview rendition does not match the current contract.");
  if (
    displayInfo.format !== MagickFormat.Jpeg || display.width !== 1600 ||
    display.height !== 800 || display.quality !== 78 ||
    decodedDisplay.width !== 1600 || decodedDisplay.height !== 800
  ) throw new Error("Display rendition does not match the current contract.");
  let rejectedMalformed = false;
  try {
    validatePhotoRendition(new TextEncoder().encode("not a JPEG"), "preview");
  } catch {
    rejectedMalformed = true;
  }
  if (!rejectedMalformed) {
    throw new Error("Malformed rendition bytes were accepted.");
  }
  let rejectedOversizedPreview = false;
  try {
    validatePhotoRendition(display.bytes, "preview");
  } catch {
    rejectedOversizedPreview = true;
  }
  if (!rejectedOversizedPreview) {
    throw new Error("An oversized preview sidecar was accepted.");
  }

  const small = ImageMagick.read(
    MagickColors.White,
    320,
    200,
    (image) => image.write(MagickFormat.Png, (bytes) => bytes.slice()),
  );
  const noUpscale = encodePhotoRendition(small, "preview");
  if (noUpscale.width !== 320 || noUpscale.height !== 200) {
    throw new Error("Small source image was unexpectedly upscaled.");
  }
});
