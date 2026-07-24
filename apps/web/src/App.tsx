import { useState, type FormEvent } from 'react';

import type { ApiErrorResponse, PreviewSuccessResponse } from '@ifnet/contracts';
import { Alert, Button, ConfigProvider, Input, Spin } from 'antd';

type PreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { message: string; status: 'error' }
  | { preview: PreviewSuccessResponse; status: 'success' };

export function App() {
  const [url, setUrl] = useState('');
  const [state, setState] = useState<PreviewState>({ status: 'idle' });

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (url.trim() === '' || state.status === 'loading') return;

    setState({ status: 'loading' });
    try {
      const response = await fetch('/api/previews', {
        body: JSON.stringify({ url: url.trim() }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      const result = (await response.json()) as PreviewSuccessResponse | ApiErrorResponse;

      if (!response.ok || 'error' in result) {
        setState({
          message: 'error' in result ? result.error.message : '视频解析失败，请稍后重试。',
          status: 'error',
        });
        return;
      }
      setState({ preview: result, status: 'success' });
    } catch {
      setState({ message: '暂时无法连接解析服务，请检查网络后重试。', status: 'error' });
    }
  }

  return (
    <ConfigProvider
      theme={{
        token: {
          borderRadius: 3,
          colorPrimary: '#d9512c',
          fontFamily: 'PingFang SC, Microsoft YaHei, sans-serif',
        },
      }}
    >
      <main className="page-shell">
        <header className="masthead">
          <a className="brand" href="/" aria-label="IFNET Video Relay 首页">
            <span className="brand-mark" aria-hidden="true">
              IF
            </span>
            <span>Video Relay</span>
          </a>
          <span className="build-label">安全预览 · PUBLIC BETA</span>
        </header>

        <section className="preview-workspace" aria-labelledby="page-title">
          <div className="intro-panel">
            <p className="eyebrow">WEIBO VIDEO / SAFE INSPECTION</p>
            <h1 id="page-title">
              先看清，
              <span>再保存。</span>
            </h1>
            <p className="hero-copy">
              粘贴公开微博视频地址。我们会逐跳检查链接，并自动选择 500 MB 内的最高可用画质。
            </p>

            <form className="url-form" onSubmit={handleSubmit}>
              <label htmlFor="weibo-url">微博视频链接</label>
              <div className="url-controls">
                <Input
                  id="weibo-url"
                  autoComplete="url"
                  inputMode="url"
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://weibo.com/... 或 https://t.cn/..."
                  size="large"
                  value={url}
                />
                <Button
                  htmlType="submit"
                  loading={state.status === 'loading'}
                  size="large"
                  type="primary"
                >
                  安全解析
                </Button>
              </div>
              <p className="form-hint">仅支持无需登录即可访问的公开微博视频。</p>
            </form>

            {state.status === 'error' ? (
              <Alert
                className="preview-error"
                description={state.message}
                showIcon
                title="链接未能解析"
                type="error"
              />
            ) : null}
          </div>

          <div className="ticket-stage" aria-live="polite">
            {state.status === 'idle' ? <EmptyTicket /> : null}
            {state.status === 'loading' ? <LoadingTicket /> : null}
            {state.status === 'error' ? <EmptyTicket failed /> : null}
            {state.status === 'success' ? <PreviewTicket preview={state.preview} /> : null}
          </div>
        </section>

        <section className="safety-rail" aria-label="解析流程">
          <span>01 校验来源</span>
          <span>02 逐跳检查</span>
          <span>03 选择画质</span>
          <strong>预览不消耗下载额度</strong>
        </section>

        <footer>
          <span>video.ifnet.top</span>
          <p>仅下载自己拥有权利或获授权保存的公开内容。</p>
        </footer>
      </main>
    </ConfigProvider>
  );
}

function EmptyTicket({ failed = false }: { failed?: boolean }) {
  return (
    <div className={`empty-ticket${failed ? ' is-failed' : ''}`}>
      <div className="signal-disc" aria-hidden="true">
        <span />
      </div>
      <p>{failed ? 'CHECK FAILED' : 'AWAITING LINK'}</p>
      <strong>{failed ? '请修正链接后再次解析' : '视频信息将在这里展开'}</strong>
      <span>标题 · 封面 · 时长 · 画质 · 大小</span>
    </div>
  );
}

function LoadingTicket() {
  return (
    <div className="loading-ticket">
      <Spin size="large" />
      <p>正在沿链接逐站检查…</p>
      <span>通常只需几秒，请不要关闭页面。</span>
    </div>
  );
}

function PreviewTicket({ preview }: { preview: PreviewSuccessResponse }) {
  return (
    <article className="preview-ticket">
      <div className="ticket-status">
        <span className="status-dot" aria-hidden="true" />
        安全检查通过
        <span>PREVIEW READY</span>
      </div>
      <img src={preview.thumbnailUrl} alt="视频封面" />
      <div className="ticket-copy">
        <p className="ticket-id">WEIBO / {preview.videoId}</p>
        <h2>{preview.title}</h2>
        <dl>
          <div>
            <dt>时长</dt>
            <dd>{formatDuration(preview.durationSeconds)}</dd>
          </div>
          <div>
            <dt>选定画质</dt>
            <dd>{preview.resolution}</dd>
          </div>
          <div>
            <dt>预计大小</dt>
            <dd>{formatBytes(preview.estimatedBytes)}</dd>
          </div>
        </dl>
        {!preview.sizeKnown ? (
          <p className="runtime-note">大小暂不可知，生成文件时仍会强制校验 500 MB 上限。</p>
        ) : null}
      </div>
    </article>
  );
}

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '大小未知';
  return `${(bytes / 1024 / 1024).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
}
