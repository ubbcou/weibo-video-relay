import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readWebFile(path: string): string {
  return readFileSync(resolve(webRoot, path), 'utf8');
}

describe('site discovery metadata', () => {
  it('publishes consistent canonical, social, and structured metadata', () => {
    const html = readWebFile('index.html');

    expect(html).toContain('<title>公开微博视频下载｜安全解析与临时保存 - IFNET</title>');
    expect(html).toContain('<link rel="canonical" href="https://wb.ifnet.top/" />');
    expect(html).toContain(
      '<meta property="og:image" content="https://wb.ifnet.top/og-cover.png" />',
    );

    const jsonLd = html.match(
      /<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/,
    )?.[1];
    expect(jsonLd).toBeDefined();

    const structuredData = JSON.parse(jsonLd ?? '{}') as {
      '@graph'?: Array<{ '@type'?: string; url?: string }>;
    };
    expect(structuredData['@graph']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ '@type': 'WebSite', url: 'https://wb.ifnet.top/' }),
        expect.objectContaining({ '@type': 'WebApplication', url: 'https://wb.ifnet.top/' }),
      ]),
    );
  });

  it('allows public discovery while excluding internal endpoints', () => {
    const robots = readWebFile('public/robots.txt');

    expect(robots).toContain('User-agent: OAI-SearchBot');
    expect(robots).toContain('Disallow: /api/');
    expect(robots).toContain('Sitemap: https://wb.ifnet.top/sitemap.xml');
    expect(readWebFile('public/sitemap.xml')).toContain('<loc>https://wb.ifnet.top/</loc>');
  });

  it('publishes machine-readable product boundaries and brand assets', () => {
    const llms = readWebFile('public/llms.txt');

    expect(llms).toContain('不要求访客提供微博账号、Cookie');
    expect(llms).toContain('单个下载文件最大 500 MB');
    expect(llms).toContain('生成文件临时保留 30 分钟');
    expect(readWebFile('public/logo.svg')).toContain('viewBox="0 0 64 64"');
  });
});
