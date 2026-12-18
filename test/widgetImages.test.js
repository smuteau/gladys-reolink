import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WidgetImages, rawBase64 } from '../src/widgetImages.js';

const imageOf = (text) => `image/jpg;base64,${Buffer.from(text).toString('base64')}`;

test('only an image published to Gladys has a base64', () => {
  assert.equal(rawBase64('image/jpg;base64,/9j/AA'), '/9j/AA');
  assert.equal(rawBase64('image/jpg;base64,'), null);
  assert.equal(rawBase64(null), null);
  assert.equal(rawBase64('not an image'), null);
});

test('the full image is served as it is, the thumbnail made once', async () => {
  let shrinks = 0;
  const images = new WidgetImages({
    shrink: async () => {
      shrinks += 1;
      return Buffer.from('small');
    },
  });
  const keys = images.remember('cam-1', imageOf('large'));
  assert.equal(await images.get(keys.full), Buffer.from('large').toString('base64'));
  assert.equal(await images.get(keys.thumb), Buffer.from('small').toString('base64'));
  await images.get(keys.thumb);
  assert.equal(shrinks, 1);
});

test('without ffmpeg, the thumbnail is the full image', async () => {
  const images = new WidgetImages({
    shrink: async () => {
      throw new Error('FFMPEG_NOT_FOUND');
    },
  });
  const keys = images.remember('cam-1', imageOf('large'));
  assert.equal(await images.get(keys.thumb), Buffer.from('large').toString('base64'));
});

test('the previous image stays answerable, the one before is dropped', async () => {
  const images = new WidgetImages({ shrink: async (jpeg) => jpeg });
  const first = images.remember('cam-1', imageOf('one'));
  const second = images.remember('cam-1', imageOf('two'));
  await images.get(first.full);
  images.remember('cam-1', imageOf('three'));
  await images.get(second.full);
  await assert.rejects(images.get(first.full), /REOLINK_IMAGE_UNKNOWN/);
  await assert.rejects(images.get('img-unknown'), /REOLINK_IMAGE_UNKNOWN/);
  // A camera without image has no key.
  assert.equal(images.remember('cam-2', undefined), null);
});
