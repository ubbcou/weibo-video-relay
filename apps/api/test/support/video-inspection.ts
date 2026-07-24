import type { VideoInspection } from '../../src/runtime/external-services.js';

export function createSuccessfulVideoInspection(): VideoInspection {
  return {
    durationSeconds: 95,
    formats: [
      {
        container: 'mp4',
        estimatedBytes: 120 * 1024 * 1024,
        formatId: 'mp4-1080p',
        height: 1080,
        mediaUrl: 'https://f.video.weibocdn.com/video.mp4',
        width: 1920,
      },
    ],
    thumbnailUrl: 'https://wx1.sinaimg.cn/cover.jpg',
    title: '测试视频',
    videoId: '5054085358092320',
  };
}
