// -----------------------------------------------------------------------------
// The camera images the dashboard widgets show.
//
// A widget content names its images by key, and the core asks for the bytes
// of each key separately, caching them one hour BY KEY. So the key has to
// change whenever the image does: it is built from a hash of the image, which
// Gladys hands over with the devices (the last image published for each
// camera). The widgets therefore never capture anything themselves: showing a
// dashboard never wakes a battery camera.
//
// Two sizes: the full image for the one-camera widget, and a small thumbnail
// for the rows of the overview, which render it 48 px wide. The thumbnail is
// re-encoded once per image, on first request; when ffmpeg is unavailable the
// full image is served instead, which the core accepts as well (an image
// published to Gladys is at most 150 KB, the core takes up to 300 KB).
// -----------------------------------------------------------------------------

import { createHash } from 'node:crypto';

/** The two sizes, as the prefix of their key. */
const KINDS = { FULL: 'img', THUMB: 'thumb' };

/**
 * How many images are kept per camera. The previous one stays answerable: a
 * dashboard may still hold a content naming it when the next image arrives.
 */
const KEPT_PER_CAMERA = 2;

/**
 * The raw base64 of an image published to Gladys (`image/jpg;base64,...`).
 * @param {unknown} gladysImage - The image as Gladys stores it.
 * @returns {string|null} The base64, or null when it is not an image.
 * @example
 * rawBase64('image/jpg;base64,/9j/AA'); // '/9j/AA'
 */
export function rawBase64(gladysImage) {
  if (typeof gladysImage !== 'string' || !gladysImage.startsWith('image/')) {
    return null;
  }
  const comma = gladysImage.indexOf(',');
  const base64 = comma === -1 ? '' : gladysImage.slice(comma + 1);
  return base64.length > 0 ? base64 : null;
}

/**
 * The images of the cameras, by key.
 * @example
 * const images = new WidgetImages({ shrink: (jpeg) => reencode(jpeg, 160, 5, 10000) });
 * const keys = images.remember(device.external_id, lastImage);
 */
export class WidgetImages {
  /**
   * @param {object} options - The dependencies.
   * @param {(jpeg: Buffer) => Promise<Buffer>} options.shrink - Makes the
   * thumbnail.
   */
  constructor({ shrink }) {
    this.shrink = shrink;
    /**
     * Per device external id, its latest images, newest first.
     * @type {Map<string, Array<{ hash: string, base64: string }>>}
     */
    this.cameras = new Map();
    /**
     * The thumbnails made or being made, by image hash.
     * @type {Map<string, Promise<string>>}
     */
    this.thumbnails = new Map();
  }

  /**
   * Remember the current image of a camera and give its keys.
   * @param {string} externalId - The device external id.
   * @param {unknown} gladysImage - Its last image, as Gladys stores it.
   * @returns {{ full: string, thumb: string }|null} The keys, or null when the
   * camera has no image yet.
   * @example
   * images.remember(device.external_id, feature.last_value_string);
   */
  remember(externalId, gladysImage) {
    const base64 = rawBase64(gladysImage);
    if (!base64) {
      return null;
    }
    const hash = createHash('sha1').update(base64).digest('hex').slice(0, 20);
    const kept = this.cameras.get(externalId) || [];
    if (kept[0]?.hash !== hash) {
      const next = [{ hash, base64 }, ...kept.filter((entry) => entry.hash !== hash)];
      next.slice(KEPT_PER_CAMERA).forEach((entry) => this.thumbnails.delete(entry.hash));
      this.cameras.set(externalId, next.slice(0, KEPT_PER_CAMERA));
    }
    return { full: `${KINDS.FULL}-${hash}`, thumb: `${KINDS.THUMB}-${hash}` };
  }

  /**
   * The raw base64 of an image key, as the core asks for it.
   * @param {string} imageKey - A key given by `remember`.
   * @returns {Promise<string>} The raw base64 (no `data:` prefix).
   * @example
   * await images.get('thumb-3f9a2c…');
   */
  async get(imageKey) {
    const [kind, hash] = String(imageKey).split('-');
    const entry = this.find(hash);
    if (!entry || !Object.values(KINDS).includes(kind)) {
      throw new Error(`REOLINK_IMAGE_UNKNOWN:${imageKey}`);
    }
    if (kind === KINDS.FULL) {
      return entry.base64;
    }
    let thumbnail = this.thumbnails.get(hash);
    if (!thumbnail) {
      thumbnail = this.shrink(Buffer.from(entry.base64, 'base64'))
        .then((jpeg) => jpeg.toString('base64'))
        // No ffmpeg, or a frame it could not read: the full image still fits.
        .catch(() => entry.base64);
      this.thumbnails.set(hash, thumbnail);
    }
    return thumbnail;
  }

  /**
   * Find a kept image by its hash.
   * @param {string} hash - The hash part of a key.
   * @returns {{ hash: string, base64: string }|undefined} The image.
   * @example
   * images.find('3f9a2c…');
   */
  find(hash) {
    for (const kept of this.cameras.values()) {
      const entry = kept.find((candidate) => candidate.hash === hash);
      if (entry) {
        return entry;
      }
    }
    return undefined;
  }
}
