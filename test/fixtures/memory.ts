import { stagedBlob, uploadedImage } from "../../src/core/blobs.ts";

/** A PNG header padded to `size` bytes: the service reads its dimensions, never its pixels. */
export const pngOfSize = (size: number) => {
  const bytes = new Uint8Array(size);

  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  bytes.set([0, 0, 2, 0, 0, 0, 2, 0, 8], 16);

  return bytes;
};

/** `bytes` as a stored image: the store keeps its size and bytes as given. */
export const inlineImage = (bytes: Uint8Array) =>
  stagedBlob(uploadedImage({ bytes, width: 512, height: 512 }), bytes);
