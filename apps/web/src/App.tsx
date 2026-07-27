import { useEffect, useState, type FormEvent } from 'react';

import type {
  ApiErrorResponse,
  CreateDownloadTaskResponse,
  DownloadApiErrorResponse,
  DownloadTaskResponse,
  PreviewErrorCode,
  PreviewQuota,
  PreviewSuccessResponse,
} from '@ifnet/contracts';
import { Alert, Button, ConfigProvider, Input, Spin } from 'antd';

import { formatPreviewErrorMessage } from './preview-error.js';

type PreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { code?: PreviewErrorCode; message: string; status: 'error' }
  | { preview: PreviewSuccessResponse; status: 'success' };

type TaskState =
  | { status: 'idle' }
  | { status: 'creating' }
  | { message: string; status: 'error' }
  | { task: DownloadTaskResponse; taskToken: string; status: 'created' };

export function App() {
  const [url, setUrl] = useState('');
  const [state, setState] = useState<PreviewState>({ status: 'idle' });
  const [quota, setQuota] = useState<PreviewQuota>();
  const [taskState, setTaskState] = useState<TaskState>({ status: 'idle' });

  useEffect(() => {
    if (
      taskState.status !== 'created' ||
      taskState.task.status === 'completed' ||
      taskState.task.status === 'failed'
    ) {
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/tasks/${taskState.task.taskId}`, {
          headers: { authorization: `Bearer ${taskState.taskToken}` },
        });
        const result = (await response.json()) as DownloadTaskResponse | DownloadApiErrorResponse;
        if (cancelled) return;
        if (!response.ok || 'error' in result) {
          setTaskState({
            message: 'error' in result ? result.error.message : '任务状态暂时无法获取。',
            status: 'error',
          });
          return;
        }
        setTaskState({ task: result, taskToken: taskState.taskToken, status: 'created' });
      } catch {
        if (!cancelled) setTaskState({ message: '任务状态暂时无法获取。', status: 'error' });
      }
    }, 2_000);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [taskState]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (url.trim() === '' || state.status === 'loading') return;

    setState({ status: 'loading' });
    setTaskState({ status: 'idle' });
    try {
      const response = await fetch('/api/previews', {
        body: JSON.stringify({ url: url.trim() }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      const result = (await response.json()) as PreviewSuccessResponse | ApiErrorResponse;
      if ('quota' in result && result.quota) setQuota(result.quota);

      if (!response.ok || 'error' in result) {
        setState({
          code: 'error' in result ? result.error.code : undefined,
          message:
            'error' in result
              ? formatPreviewErrorMessage(result.error)
              : '视频解析失败，请稍后重试。',
          status: 'error',
        });
        return;
      }
      setState({ preview: result, status: 'success' });
    } catch {
      setState({ message: '暂时无法连接解析服务，请检查网络后重试。', status: 'error' });
    }
  }

  async function handleCreateTask(preview: PreviewSuccessResponse) {
    if (taskState.status === 'creating') return;
    setTaskState({ status: 'creating' });
    try {
      const response = await fetch('/api/tasks', {
        body: JSON.stringify({ previewToken: preview.previewToken }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      const result = (await response.json()) as
        CreateDownloadTaskResponse | DownloadApiErrorResponse;
      if (!response.ok || 'error' in result) {
        setTaskState({
          message: 'error' in result ? result.error.message : '下载任务创建失败，请稍后重试。',
          status: 'error',
        });
        return;
      }
      setTaskState({
        task: { status: result.status, taskId: result.taskId },
        taskToken: result.taskToken,
        status: 'created',
      });
    } catch {
      setTaskState({ message: '暂时无法连接下载服务，请稍后重试。', status: 'error' });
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
              {quota ? <QuotaStatus quota={quota} /> : null}
            </form>

            {state.status === 'error' ? (
              <Alert
                className="preview-error"
                description={state.message}
                showIcon
                title={errorTitle(state.code)}
                type="error"
              />
            ) : null}
          </div>

          <div className="ticket-stage" aria-live="polite">
            {state.status === 'idle' ? <EmptyTicket /> : null}
            {state.status === 'loading' ? <LoadingTicket /> : null}
            {state.status === 'error' ? <EmptyTicket failed /> : null}
            {state.status === 'success' ? (
              <PreviewTicket
                onCreateTask={() => void handleCreateTask(state.preview)}
                preview={state.preview}
                taskState={taskState}
              />
            ) : null}
          </div>
        </section>

        <section className="safety-rail" aria-label="解析流程">
          <span>01 校验来源</span>
          <span>02 逐跳检查</span>
          <span>03 选择画质</span>
          <strong>预览不消耗下载额度</strong>
        </section>

        <footer>
          <span>wb.ifnet.top</span>
          <p>仅下载自己拥有权利或获授权保存的公开内容。</p>
        </footer>
      </main>
    </ConfigProvider>
  );
}

function QuotaStatus({ quota }: { quota: PreviewQuota }) {
  return (
    <div className="quota-status" aria-live="polite">
      <span>今日剩余 {quota.dailyRemaining} 次</span>
      <span>本分钟剩余 {quota.minuteRemaining} 次</span>
      <span>{formatResetTime(quota.resetsAt)} 重置</span>
    </div>
  );
}

function errorTitle(code: PreviewErrorCode | undefined): string {
  if (code === 'PREVIEW_MINUTE_LIMIT') return '解析过于频繁';
  if (code === 'PREVIEW_DAILY_LIMIT') return '今日解析额度已用完';
  if (code === 'PREVIEW_CAPACITY') return '解析服务正在忙';
  if (code === 'PREVIEW_TIMEOUT') return '解析等待超时';
  return '链接未能解析';
}

function formatResetTime(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
    minute: '2-digit',
    month: '2-digit',
    timeZone: 'Asia/Shanghai',
  }).format(new Date(value));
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

function PreviewTicket({
  onCreateTask,
  preview,
  taskState,
}: {
  onCreateTask: () => void;
  preview: PreviewSuccessResponse;
  taskState: TaskState;
}) {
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
        <TaskAction onCreateTask={onCreateTask} taskState={taskState} />
      </div>
    </article>
  );
}

function TaskAction({
  onCreateTask,
  taskState,
}: {
  onCreateTask: () => void;
  taskState: TaskState;
}) {
  if (taskState.status === 'idle' || taskState.status === 'creating') {
    return (
      <Button
        block
        className="create-task-button"
        loading={taskState.status === 'creating'}
        onClick={onCreateTask}
        size="large"
        type="primary"
      >
        生成下载文件
      </Button>
    );
  }
  if (taskState.status === 'error') {
    return <Alert className="task-message" description={taskState.message} showIcon type="error" />;
  }

  const task = taskState.task;
  if (task.status === 'completed') {
    return (
      <div className="task-message is-complete">
        <strong>MP4 已生成</strong>
        <span>
          {formatBytes(task.fileSize)} · {formatResetTime(task.expiresAt)} 前可下载
        </span>
        <Button block href={task.downloadUrl} size="large" type="primary">
          下载 MP4
        </Button>
      </div>
    );
  }
  if (task.status === 'failed') {
    return (
      <Alert className="task-message" description={task.error.message} showIcon type="error" />
    );
  }

  const label =
    task.status === 'queued'
      ? '任务正在排队'
      : task.status === 'downloading'
        ? '正在下载视频'
        : '正在无损合并 MP4';
  return (
    <div className="task-message is-processing" aria-live="polite">
      <Spin size="small" />
      <strong>{label}</strong>
      {'downloadedBytes' in task && task.downloadedBytes > 0 ? (
        <span>已处理 {formatBytes(task.downloadedBytes)}</span>
      ) : (
        <span>页面会自动刷新任务状态。</span>
      )}
    </div>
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
