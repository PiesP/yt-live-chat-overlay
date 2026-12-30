// SPDX-License-Identifier: MIT

import { VideoPauseController } from '@app/video-pause-controller';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

function createVideo(paused: boolean): HTMLVideoElement {
  const video = document.createElement('video');
  video.className = 'html5-main-video';
  Object.defineProperty(video, 'paused', {
    configurable: true,
    value: paused,
  });
  return video;
}

function setPictureInPictureVideo(video: HTMLVideoElement | null): void {
  Object.defineProperty(document, 'pictureInPictureElement', {
    configurable: true,
    value: video,
  });
}

describe('VideoPauseController', () => {
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'pictureInPictureElement');
    document.body.replaceChildren();
  });

  it('keeps the page overlay paused when playback starts in PiP', () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    const video = createVideo(false);
    player.append(video);
    document.body.append(player);

    const setPaused = vi.fn();
    const controller = new VideoPauseController();
    controller.start({ pauseable: { setPaused }, isDisposed: () => false });

    setPictureInPictureVideo(video);
    video.dispatchEvent(new Event('enterpictureinpicture'));
    expect(setPaused).toHaveBeenLastCalledWith(true);
    setPaused.mockClear();
    Object.defineProperty(video, 'paused', { configurable: true, value: true });
    video.dispatchEvent(new Event('pause'));
    expect(setPaused).toHaveBeenCalledExactlyOnceWith(true);

    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    video.dispatchEvent(new Event('play'));
    video.dispatchEvent(new Event('playing'));

    expect(setPaused.mock.calls).toEqual([[true], [true], [true]]);
    expect(setPaused).not.toHaveBeenCalledWith(false);

    setPictureInPictureVideo(null);
    video.dispatchEvent(new Event('leavepictureinpicture'));
    expect(setPaused).toHaveBeenLastCalledWith(false);
    controller.stop();
  });

  it('keeps an already-playing PiP video paused when the controller first binds', () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    const video = createVideo(false);
    player.append(video);
    document.body.append(player);
    setPictureInPictureVideo(video);

    const setPaused = vi.fn();
    const controller = new VideoPauseController();
    controller.start({ pauseable: { setPaused }, isDisposed: () => false });

    expect(setPaused).toHaveBeenCalledWith(true);
    expect(setPaused).not.toHaveBeenCalledWith(false);
    controller.stop();
  });

  it('keeps the overlay paused after leaving PiP until buffering ends', () => {
    const video = createVideo(false);
    document.body.append(video);
    const setPaused = vi.fn();
    const controller = new VideoPauseController();
    controller.start({ pauseable: { setPaused }, isDisposed: () => false });
    try {
      setPictureInPictureVideo(video);
      video.dispatchEvent(new Event('enterpictureinpicture'));
      video.dispatchEvent(new Event('waiting'));
      setPaused.mockClear();
      setPictureInPictureVideo(null);
      video.dispatchEvent(new Event('leavepictureinpicture'));
      video.dispatchEvent(new Event('play'));
      expect(setPaused).not.toHaveBeenCalledWith(false);
      video.dispatchEvent(new Event('playing'));
      expect(setPaused).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      controller.stop();
    }
  });

  it('preserves a user pause when leaving PiP', () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    const video = createVideo(false);
    player.append(video);
    document.body.append(player);

    const setPaused = vi.fn();
    const controller = new VideoPauseController();
    controller.start({ pauseable: { setPaused }, isDisposed: () => false });

    setPictureInPictureVideo(video);
    video.dispatchEvent(new Event('enterpictureinpicture'));
    Object.defineProperty(video, 'paused', { configurable: true, value: true });
    video.dispatchEvent(new Event('pause'));
    setPaused.mockClear();
    setPictureInPictureVideo(null);
    video.dispatchEvent(new Event('leavepictureinpicture'));

    expect(setPaused).not.toHaveBeenCalledWith(false);
    controller.stop();
  });

  it('recognizes a stall with a loaded frame before binding', () => {
    const video = createVideo(false);
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      value: HTMLMediaElement.HAVE_CURRENT_DATA,
    });
    document.body.append(video);
    const setPaused = vi.fn();
    const controller = new VideoPauseController();
    controller.start({ pauseable: { setPaused }, isDisposed: () => false });
    try {
      expect(setPaused).toHaveBeenCalledExactlyOnceWith(true);
      video.dispatchEvent(new Event('playing'));
      expect(setPaused).toHaveBeenLastCalledWith(false);
    } finally {
      controller.stop();
    }
  });

  it('synchronizes an already-paused initial video', () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    player.append(createVideo(true));
    document.body.append(player);

    const setPaused = vi.fn();
    const controller = new VideoPauseController();
    controller.start({
      pauseable: { setPaused },
      isDisposed: () => false,
    });

    expect(setPaused).toHaveBeenCalledWith(true);
    controller.stop();
  });

  it('synchronizes the paused state after SPA video rebinding', async () => {
    vi.useFakeTimers();
    const player = document.createElement('div');
    player.id = 'movie_player';
    const firstVideo = createVideo(false);
    player.append(firstVideo);
    document.body.append(player);

    const setPaused = vi.fn();
    const controller = new VideoPauseController();
    controller.start({
      pauseable: { setPaused },
      isDisposed: () => false,
    });
    setPaused.mockClear();

    firstVideo.remove();
    player.append(createVideo(true));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);

    expect(setPaused).toHaveBeenCalledWith(true);
    controller.stop();
  });

  it.each([true, false])(
    'synchronizes a playing replacement after paused=%s',
    async (previousPaused) => {
      vi.useFakeTimers();
      const player = document.createElement('div');
      player.id = 'movie_player';
      const firstVideo = createVideo(previousPaused);
      player.append(firstVideo);
      document.body.append(player);

      const setPaused = vi.fn();
      const controller = new VideoPauseController();
      controller.start({
        pauseable: { setPaused },
        isDisposed: () => false,
      });
      setPaused.mockClear();

      firstVideo.remove();
      player.append(createVideo(false));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);

      expect(setPaused).toHaveBeenCalledExactlyOnceWith(false);
      controller.stop();
    }
  );

  it('retires old video events on replacement and every binding on stop or restart', async () => {
    vi.useFakeTimers();
    const player = document.createElement('div');
    player.id = 'movie_player';
    const firstVideo = createVideo(true);
    const nextVideo = createVideo(false);
    player.append(firstVideo);
    document.body.append(player);
    const firstPause = vi.fn();
    const secondPause = vi.fn();
    const controller = new VideoPauseController();
    controller.start({ pauseable: { setPaused: firstPause }, isDisposed: () => false });
    firstVideo.replaceWith(nextVideo);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(firstPause).toHaveBeenLastCalledWith(false);
    firstPause.mockClear();
    firstVideo.dispatchEvent(new Event('play'));
    firstVideo.dispatchEvent(new Event('enterpictureinpicture'));
    expect(firstPause).not.toHaveBeenCalled();
    nextVideo.dispatchEvent(new Event('waiting'));
    expect(firstPause).toHaveBeenCalledWith(true);
    controller.start({ pauseable: { setPaused: secondPause }, isDisposed: () => false });
    firstPause.mockClear();
    nextVideo.dispatchEvent(new Event('waiting'));
    nextVideo.dispatchEvent(new Event('playing'));
    expect(firstPause).not.toHaveBeenCalled();
    expect(secondPause).toHaveBeenCalledWith(false);
    controller.stop();
    secondPause.mockClear();
    nextVideo.dispatchEvent(new Event('pause'));
    expect(secondPause).not.toHaveBeenCalled();
  });
});
