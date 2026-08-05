import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import {
  millisecondsUntilNextShanghaiDay,
  type ApiErrorResponse,
  type CreateDownloadTaskResponse,
  type DownloadApiErrorResponse,
  type DownloadQuota,
  type DownloadTaskResponse,
  type PreviewErrorCode,
  type PreviewQuota,
  type PreviewSuccessResponse,
  type SessionErrorResponse,
  type SessionIdentityResponse,
} from '@ifnet/contracts';
import { Alert, Button, ConfigProvider, Input, Progress, Spin, type InputRef } from 'antd';

import { formatPreviewErrorMessage } from './preview-error.js';
import { INVALID_WEIBO_URL_MESSAGE, isSupportedWeiboUrl } from './weibo-url.js';

const TASK_STORAGE_KEY = 'ifnet:weibo-download-tasks:v1';
const MAX_LOCAL_TASKS = 5;
const VISIBLE_POLL_MS = 2_000;
const HIDDEN_POLL_MS = 10_000;
const MAX_POLL_MS = 60_000;
const QUOTA_POLL_MS = 10_000;
const SESSION_POLL_MS = 60_000;

function useVisibilityPolling(callback: () => void | Promise<void>, intervalMs: number) {
  useEffect(() => {
    const refresh = () => void callback();
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };

    refresh();
    const timer = window.setInterval(refresh, intervalMs);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refresh);
    };
  }, [callback, intervalMs]);
}

type PreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { code?: PreviewErrorCode; message: string; status: 'error' }
  | { preview: PreviewSuccessResponse; status: 'success' };

interface StoredTask {
  createdAt: number;
  taskId: string;
  title: string;
  videoId: string;
}

type TaskState =
  | { status: 'idle' }
  | { status: 'creating' }
  | { message: string; status: 'error' }
  | { record: StoredTask; status: 'created' };

type SessionState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'visitor' }
  | { identity: Extract<SessionIdentityResponse, { kind: 'member' }>; status: 'member' };

export function App() {
  const [url, setUrl] = useState('');
  const [urlError, setUrlError] = useState<string>();
  const [state, setState] = useState<PreviewState>({ status: 'idle' });
  const [quota, setQuota] = useState<PreviewQuota>();
  const [downloadQuota, setDownloadQuota] = useState<DownloadQuota>();
  const [taskState, setTaskState] = useState<TaskState>({ status: 'idle' });
  const [sessionState, setSessionState] = useState<SessionState>({ status: 'loading' });
  const [sessionPanelOpen, setSessionPanelOpen] = useState(false);
  const [sessionNotice, setSessionNotice] = useState<string>();
  const [storedTasks, setStoredTasks] = useState<StoredTask[]>(readStoredTasks);
  const [storageDay, setStorageDay] = useState(() => shanghaiDay(Date.now()));
  const urlInputRef = useRef<InputRef>(null);

  const refreshDownloadQuota = useCallback(async () => {
    try {
      const response = await fetch('/api/tasks/quota');
      if (!response.ok) return;
      setDownloadQuota((await response.json()) as DownloadQuota);
    } catch {
      // Keep the last known quota while the service is temporarily unavailable.
    }
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const response = await fetch('/api/session', { credentials: 'same-origin' });
      if (!response.ok) {
        setSessionState((current) =>
          current.status === 'loading' ? { status: 'unavailable' } : current,
        );
        return;
      }
      const identity = (await response.json()) as SessionIdentityResponse;
      setSessionState((current) => {
        if (identity.kind === 'member') return { identity, status: 'member' };
        if (current.status === 'member') {
          setSessionNotice('个人会话已失效，请重新输入访问密钥。');
          setSessionPanelOpen(true);
          void refreshDownloadQuota();
        }
        return { status: 'visitor' };
      });
    } catch {
      setSessionState((current) =>
        current.status === 'loading' ? { status: 'unavailable' } : current,
      );
    }
  }, [refreshDownloadQuota]);

  useEffect(() => {
    window.localStorage.setItem(TASK_STORAGE_KEY, JSON.stringify(storedTasks));
  }, [storedTasks]);

  useVisibilityPolling(refreshDownloadQuota, QUOTA_POLL_MS);
  useVisibilityPolling(refreshSession, SESSION_POLL_MS);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const currentDay = shanghaiDay(Date.now());
      setStoredTasks((current) => tasksFromDay(current, currentDay));
      setTaskState((current) =>
        current.status === 'created' && shanghaiDay(current.record.createdAt) !== currentDay
          ? { status: 'idle' }
          : current,
      );
      setStorageDay(currentDay);
      void refreshDownloadQuota();
    }, millisecondsUntilNextShanghaiDay(Date.now()));
    return () => window.clearTimeout(timer);
  }, [refreshDownloadQuota, storageDay]);

  function forgetTask(taskId: string) {
    setStoredTasks((current) => current.filter((task) => task.taskId !== taskId));
    setTaskState((current) =>
      current.status === 'created' && current.record.taskId === taskId
        ? { status: 'idle' }
        : current,
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.status === 'loading') return;
    const normalizedUrl = url.trim();
    if (normalizedUrl === '') {
      setUrlError('请先粘贴微博视频链接。');
      urlInputRef.current?.focus();
      return;
    }
    if (!isSupportedWeiboUrl(normalizedUrl)) {
      setUrlError(INVALID_WEIBO_URL_MESSAGE);
      setState({ status: 'idle' });
      urlInputRef.current?.focus();
      return;
    }

    setUrlError(undefined);
    setState({ status: 'loading' });
    setTaskState({ status: 'idle' });
    try {
      const response = await fetch('/api/previews', {
        body: JSON.stringify({ url: normalizedUrl }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      const result = (await response.json()) as PreviewSuccessResponse | ApiErrorResponse;
      if ('quota' in result && result.quota) setQuota(result.quota);

      if (!response.ok || 'error' in result) {
        const code = 'error' in result ? result.error.code : undefined;
        setState({
          code,
          message:
            'error' in result
              ? formatPreviewErrorMessage(result.error)
              : '视频解析失败，请稍后重试。',
          status: 'error',
        });
        if (code === 'INVALID_URL') urlInputRef.current?.focus();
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
      if ('quota' in result && result.quota) setDownloadQuota(result.quota);
      if (!response.ok || 'error' in result) {
        setTaskState({
          message:
            'error' in result
              ? formatDownloadErrorMessage(result)
              : '下载任务创建失败，请稍后重试。',
          status: 'error',
        });
        return;
      }

      const record: StoredTask = {
        createdAt: Date.now(),
        taskId: result.taskId,
        title: preview.title,
        videoId: preview.videoId,
      };
      setStoredTasks((current) => rememberTask(current, record));
      setTaskState({ record, status: 'created' });
    } catch {
      setTaskState({ message: '暂时无法连接下载服务，请稍后重试。', status: 'error' });
    }
  }

  const activeTaskId = taskState.status === 'created' ? taskState.record.taskId : undefined;
  const historicalTasks = storedTasks.filter((task) => task.taskId !== activeTaskId);
  const invalidPreviewUrl = state.status === 'error' && state.code === 'INVALID_URL';
  const inputError = urlError ?? (invalidPreviewUrl ? state.message : undefined);
  const previewFeedback = inputError
    ? {
        id: 'weibo-url-error',
        message: inputError,
        title: inputError === INVALID_WEIBO_URL_MESSAGE ? '链接格式不正确' : '请粘贴链接',
      }
    : state.status === 'error'
      ? {
          id: 'weibo-service-error',
          message: state.message,
          title: errorTitle(state.code),
        }
      : undefined;
  const inputDescribedBy = ['weibo-url-guidance', inputError ? 'weibo-url-error' : undefined]
    .filter(Boolean)
    .join(' ');

  return (
    <ConfigProvider
      theme={{
        token: {
          borderRadius: 3,
          colorPrimary: '#b84424',
          fontFamily: 'PingFang SC, Microsoft YaHei, sans-serif',
        },
      }}
    >
      <main className="page-shell">
        <header className="masthead">
          <a className="brand" href="/" aria-label="IFNET Video Relay 首页">
            <img className="brand-mark" src="/logo.svg" alt="" width="34" height="34" />
            <span>Video Relay</span>
          </a>
          <div className="masthead-actions">
            <span className="build-label">公开微博 · 公测版</span>
            <button
              aria-expanded={sessionPanelOpen}
              aria-controls="identity-panel"
              className={`identity-trigger${sessionState.status === 'member' ? ' is-member' : ''}`}
              onClick={() => {
                setSessionNotice(undefined);
                setSessionPanelOpen((current) => !current);
              }}
              type="button"
            >
              <span aria-hidden="true" />
              {sessionState.status === 'member'
                ? `${sessionState.identity.displayName} · 已登录`
                : '个人额度'}
            </button>
            <a
              className="contact-link"
              href="mailto:ubbcou@outlook.com"
              aria-label="发送邮件至 ubbcou@outlook.com"
            >
              联系方式
            </a>
          </div>
        </header>

        {sessionPanelOpen ? (
          <IdentityPanel
            downloadQuota={downloadQuota}
            onLogin={(identity) => {
              setSessionState({ identity, status: 'member' });
              setSessionNotice('个人额度已启用，切换网络后仍会保持当前成员身份。');
              void refreshDownloadQuota();
            }}
            onLogout={() => {
              setSessionState({ status: 'visitor' });
              setSessionPanelOpen(false);
              setSessionNotice('已退出个人额度，页面已恢复访客状态。');
              void refreshDownloadQuota();
            }}
            sessionState={sessionState}
          />
        ) : null}
        {sessionNotice ? (
          <p className="session-notice" role="status">
            {sessionNotice}
          </p>
        ) : null}

        <section className="preview-workspace" aria-labelledby="page-title">
          <div className="intro-panel">
            <p className="eyebrow">IFNET / 公开微博视频下载</p>
            <h1 id="page-title">
              先看清，
              <span>再保存。</span>
            </h1>
            <p className="hero-copy">
              粘贴公开微博链接，先查看封面、时长、画质和文件大小。确认后再生成临时下载文件。
            </p>

            <form className="url-form" onSubmit={handleSubmit}>
              <label htmlFor="weibo-url">微博视频链接</label>
              <div className="url-controls">
                <Input
                  id="weibo-url"
                  ref={urlInputRef}
                  aria-describedby={inputDescribedBy}
                  aria-invalid={inputError ? true : undefined}
                  autoComplete="url"
                  inputMode="url"
                  onChange={(event) => {
                    setUrl(event.target.value);
                    if (urlError) setUrlError(undefined);
                    if (state.status === 'error') setState({ status: 'idle' });
                  }}
                  placeholder="粘贴 weibo.com 或 t.cn 视频链接"
                  size="large"
                  status={inputError ? 'error' : undefined}
                  value={url}
                />
                <Button
                  htmlType="submit"
                  loading={state.status === 'loading'}
                  size="large"
                  type="primary"
                >
                  查看视频信息
                </Button>
              </div>
              <ul className="form-guidance" id="weibo-url-guidance" aria-label="使用说明">
                <li>支持公开 weibo.com / t.cn 链接</li>
                <li>查看视频信息不扣生成次数</li>
              </ul>
              <div className="preview-feedback">
                {previewFeedback ? (
                  <div className="preview-error" id={previewFeedback.id} role="alert">
                    <strong>{previewFeedback.title}</strong>
                    <span>{previewFeedback.message}</span>
                  </div>
                ) : null}
              </div>
              {quota ? <PreviewQuotaStatus quota={quota} showResetTime={!downloadQuota} /> : null}
              {downloadQuota ? <DownloadQuotaStatus quota={downloadQuota} /> : null}
            </form>
          </div>

          <div className="ticket-stage" aria-live="polite">
            {state.status === 'idle' ? <EmptyTicket /> : null}
            {state.status === 'loading' ? <LoadingTicket /> : null}
            {state.status === 'error' ? <EmptyTicket /> : null}
            {state.status === 'success' ? (
              <PreviewTicket
                onCreateTask={() => void handleCreateTask(state.preview)}
                onForgetTask={forgetTask}
                onQuotaChange={refreshDownloadQuota}
                preview={state.preview}
                quota={downloadQuota}
                taskState={taskState}
              />
            ) : null}
          </div>
        </section>

        {historicalTasks.length > 0 ? (
          <section className="task-history" aria-labelledby="task-history-title">
            <div className="section-heading">
              <div>
                <p className="eyebrow">LOCAL / TODAY</p>
                <h2 id="task-history-title">本机今日任务</h2>
              </div>
              <span>最多保留 5 条 · 仅此浏览器</span>
            </div>
            <div className="task-history-grid">
              {historicalTasks.map((record) => (
                <article className="history-card" key={record.taskId}>
                  <p>WEIBO / {record.videoId}</p>
                  <h3>{record.title}</h3>
                  <TrackedTask
                    onForget={() => forgetTask(record.taskId)}
                    onQuotaChange={refreshDownloadQuota}
                    record={record}
                  />
                </article>
              ))}
            </div>
          </section>
        ) : null}

        <section className="safety-rail" aria-label="使用流程">
          <span>01 粘贴链接</span>
          <span>02 预览信息</span>
          <span>03 确认生成</span>
          <span>04 下载文件</span>
          <strong>生成后保留 30 分钟</strong>
        </section>

        <section className="service-facts" aria-labelledby="service-facts-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">SERVICE BOUNDARIES / 使用边界</p>
              <h2 id="service-facts-title">支持范围与数据处理</h2>
            </div>
            <p>解析和预览不会创建文件；确认生成后，下载文件仅临时保留 30 分钟。</p>
          </div>
          <dl className="fact-grid">
            <div>
              <dt>支持范围</dt>
              <dd>支持无需登录即可访问的微博长链接与 t.cn 短链接，不处理私密或受限内容。</dd>
            </div>
            <div>
              <dt>安全与隐私</dt>
              <dd>逐跳校验链接；不要求微博账号、Cookie 或其他登录凭据。</dd>
            </div>
            <div>
              <dt>文件与额度</dt>
              <dd>单个文件最大 500 MB，生成后保留 30 分钟；下载受当日额度与服务容量限制。</dd>
            </div>
          </dl>
        </section>

        <footer>
          <span>wb.ifnet.top</span>
          <p>仅下载自己拥有权利或获授权保存的公开内容。</p>
        </footer>
      </main>
    </ConfigProvider>
  );
}

function IdentityPanel({
  downloadQuota,
  onLogin,
  onLogout,
  sessionState,
}: {
  downloadQuota: DownloadQuota | undefined;
  onLogin: (identity: Extract<SessionIdentityResponse, { kind: 'member' }>) => void;
  onLogout: () => void;
  sessionState: SessionState;
}) {
  const [accessKey, setAccessKey] = useState('');
  const [feedback, setFeedback] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const value = accessKey.trim();
    if (!value) {
      setFeedback('请输入受邀成员的访问密钥。');
      return;
    }

    setFeedback(undefined);
    setSubmitting(true);
    try {
      const response = await fetch('/api/sessions', {
        body: JSON.stringify({ accessKey: value }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      const result = (await response.json()) as SessionIdentityResponse | SessionErrorResponse;
      if (!response.ok || 'error' in result) {
        setFeedback(formatSessionError(result));
        return;
      }
      if (result.kind !== 'member') {
        setFeedback('登录未完成，请稍后重试。');
        return;
      }
      setAccessKey('');
      onLogin(result);
    } catch {
      setFeedback('暂时无法连接身份服务，请检查网络后重试。');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    if (submitting) return;
    setFeedback(undefined);
    setSubmitting(true);
    try {
      const response = await fetch('/api/session', {
        credentials: 'same-origin',
        method: 'DELETE',
      });
      if (!response.ok) {
        setFeedback('退出未完成，请稍后重试。');
        return;
      }
      setAccessKey('');
      onLogout();
    } catch {
      setFeedback('暂时无法连接身份服务，请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="identity-panel" id="identity-panel" aria-label="个人额度">
      <div className="identity-panel-heading">
        <p>MEMBER PASS / 个人额度</p>
        <span>会话由 HttpOnly Cookie 保持 30 天</span>
      </div>
      {sessionState.status === 'member' ? (
        <div className="member-pass">
          <div className="member-pass-name">
            <span>当前成员</span>
            <strong>{sessionState.identity.displayName}</strong>
          </div>
          <div className="member-pass-quota">
            <span>成员额度</span>
            <strong>
              {downloadQuota ? `今日还可生成 ${downloadQuota.dailyRemaining} 次` : '正在读取额度'}
            </strong>
          </div>
          <button disabled={submitting} onClick={() => void handleLogout()} type="button">
            {submitting ? '正在退出…' : '退出'}
          </button>
        </div>
      ) : (
        <form className="access-key-form" onSubmit={handleLogin}>
          <div>
            <label htmlFor="member-access-key">访问密钥</label>
            <span id="access-key-guidance">只用于本次登录，不会保存在浏览器存储中。</span>
          </div>
          <Input.Password
            id="member-access-key"
            aria-describedby="access-key-guidance"
            autoComplete="off"
            disabled={submitting || sessionState.status === 'loading'}
            onChange={(event) => {
              setAccessKey(event.target.value);
              setFeedback(undefined);
            }}
            placeholder={
              sessionState.status === 'unavailable' ? '身份服务暂不可用' : '粘贴访问密钥'
            }
            spellCheck={false}
            status={feedback ? 'error' : undefined}
            value={accessKey}
            visibilityToggle={false}
          />
          <Button
            disabled={sessionState.status === 'loading' || sessionState.status === 'unavailable'}
            htmlType="submit"
            loading={submitting}
            type="primary"
          >
            启用个人额度
          </Button>
        </form>
      )}
      {feedback ? (
        <p className="identity-feedback" role="alert">
          {feedback}
        </p>
      ) : null}
    </section>
  );
}

function formatSessionError(result: SessionIdentityResponse | SessionErrorResponse): string {
  if (!('error' in result)) return '登录未完成，请稍后重试。';
  if (result.error.code === 'INVALID_CREDENTIAL') return '访问密钥无效，请检查后重试。';
  if (result.error.code === 'SESSION_ATTEMPT_LIMIT') return '登录尝试过于频繁，请稍后重试。';
  return '身份服务暂不可用，请稍后重试。';
}

function PreviewQuotaStatus({
  quota,
  showResetTime,
}: {
  quota: PreviewQuota;
  showResetTime: boolean;
}) {
  return (
    <div className="quota-status" aria-live="polite">
      <strong>解析次数</strong>
      <span>今天还可用 {quota.dailyRemaining} 次</span>
      <span>本分钟还可用 {quota.minuteRemaining} 次</span>
      {showResetTime ? <span>下次恢复 {formatResetTime(quota.resetsAt)}</span> : null}
    </div>
  );
}

function DownloadQuotaStatus({ quota }: { quota: DownloadQuota }) {
  const capacityState = getDownloadCapacityState(quota);
  return (
    <div
      className={`download-quota-status${capacityState.constrained ? ' is-unavailable' : ''}`}
      aria-live="polite"
    >
      <details className="download-capacity">
        <summary>
          <span className="download-service-state">
            <i aria-hidden="true" />
            <strong>{capacityState.label}</strong>
          </span>
          <span className="download-quota-remaining">
            今日可生成 <strong>{quota.dailyRemaining} 次</strong>
          </span>
          <span className="download-quota-reset">{formatResetTime(quota.resetsAt)} 重置</span>
          <span className="download-capacity-action">容量详情</span>
        </summary>
        <div>
          <span>当前还可排队 {quota.globalQueueRemaining} 个任务</span>
          <span>今天全站还可生成 {formatQuotaBytes(quota.globalBytesRemaining)}</span>
          <span>下载存储还可用 {formatQuotaBytes(quota.storageBytesRemaining)}</span>
        </div>
      </details>
      {capacityState.detail ? (
        <span className="download-capacity-detail">{capacityState.detail}</span>
      ) : null}
    </div>
  );
}

function getDownloadCapacityState(quota: DownloadQuota | undefined): {
  blocksCreationReason?: string;
  constrained: boolean;
  detail?: string;
  label: string;
} {
  if (!quota) return { constrained: false, label: '生成服务可用' };
  if (quota.availability === 'disk_pressure') {
    return {
      blocksCreationReason: '磁盘压力较高，请稍后重试',
      constrained: true,
      detail: '服务器磁盘压力较高，新任务暂不可用，请稍后重试。',
      label: '磁盘压力较高',
    };
  }
  if (quota.availability === 'storage_full') {
    return {
      blocksCreationReason: '存储空间不足，请稍后重试',
      constrained: true,
      detail: '下载存储空间不足，请等待过期文件清理后重试。',
      label: '存储空间不足',
    };
  }
  if (quota.dailyRemaining === 0) {
    return {
      blocksCreationReason: '今日个人下载额度已用完',
      constrained: true,
      detail: '今天的个人生成次数已用完，请在额度重置后重试。',
      label: '今日个人额度已用完',
    };
  }
  if (quota.globalQueueRemaining === 0) {
    return {
      blocksCreationReason: '全局下载队列已满',
      constrained: true,
      detail: '当前排队任务已达上限，请稍后重试。',
      label: '当前下载队列已满',
    };
  }
  if (quota.globalBytesRemaining === 0) {
    return {
      constrained: true,
      detail: '新的文件将在额度重置后恢复；已生成文件仍可能复用。',
      label: '今日全站生成额度已用完',
    };
  }
  return { constrained: false, label: '生成服务可用' };
}

function errorTitle(code: PreviewErrorCode | undefined): string {
  if (code === 'PREVIEW_MINUTE_LIMIT') return '解析过于频繁';
  if (code === 'PREVIEW_DAILY_LIMIT') return '今日解析额度已用完';
  if (code === 'PREVIEW_CAPACITY') return '解析服务正在忙';
  if (code === 'PREVIEW_TIMEOUT') return '解析等待超时';
  if (code === 'INVALID_URL') return '链接格式不正确';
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

function EmptyTicket() {
  return (
    <div className="empty-ticket">
      <div className="signal-disc" aria-hidden="true">
        <span />
      </div>
      <p>等待链接</p>
      <strong>视频信息将在这里展开</strong>
      <span>封面、时长、画质与文件大小</span>
    </div>
  );
}

function LoadingTicket() {
  return (
    <div className="loading-ticket">
      <Spin size="large" />
      <p>正在检查链接并获取视频信息…</p>
      <span>通常只需几秒，请不要关闭页面。</span>
    </div>
  );
}

function PreviewTicket({
  onCreateTask,
  onForgetTask,
  onQuotaChange,
  preview,
  quota,
  taskState,
}: {
  onCreateTask: () => void;
  onForgetTask: (taskId: string) => void;
  onQuotaChange: () => Promise<void>;
  preview: PreviewSuccessResponse;
  quota: DownloadQuota | undefined;
  taskState: TaskState;
}) {
  return (
    <article className="preview-ticket">
      <div className="ticket-status">
        <span className="status-dot" aria-hidden="true" />
        预览已就绪
        <span>链接检查通过</span>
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
        <TaskAction
          onCreateTask={onCreateTask}
          onForgetTask={onForgetTask}
          onQuotaChange={onQuotaChange}
          quota={quota}
          taskState={taskState}
        />
      </div>
    </article>
  );
}

function TaskAction({
  onCreateTask,
  onForgetTask,
  onQuotaChange,
  quota,
  taskState,
}: {
  onCreateTask: () => void;
  onForgetTask: (taskId: string) => void;
  onQuotaChange: () => Promise<void>;
  quota: DownloadQuota | undefined;
  taskState: TaskState;
}) {
  if (taskState.status === 'idle' || taskState.status === 'creating') {
    const unavailableReason = getDownloadCapacityState(quota).blocksCreationReason;
    return (
      <Button
        block
        className="create-task-button"
        disabled={unavailableReason !== undefined}
        loading={taskState.status === 'creating'}
        onClick={onCreateTask}
        size="large"
        type="primary"
      >
        {unavailableReason ?? '生成下载文件'}
      </Button>
    );
  }
  if (taskState.status === 'error') {
    return <Alert className="task-message" description={taskState.message} showIcon type="error" />;
  }

  return (
    <TrackedTask
      onForget={() => onForgetTask(taskState.record.taskId)}
      onQuotaChange={onQuotaChange}
      record={taskState.record}
    />
  );
}

function formatDownloadErrorMessage(result: DownloadApiErrorResponse): string {
  const retryAfterSeconds = result.error.retryAfterSeconds;
  if (retryAfterSeconds === undefined) return result.error.message;
  if (
    result.error.code === 'TASK_DAILY_LIMIT' ||
    result.error.code === 'DOWNLOAD_GLOBAL_BYTES_LIMIT'
  ) {
    return `${result.error.message}${result.quota ? `${formatResetTime(result.quota.resetsAt)} 重置。` : ''}`;
  }
  return `${result.error.message}约 ${retryAfterSeconds} 秒后可重试。`;
}

function TrackedTask({
  onForget,
  onQuotaChange,
  record,
}: {
  onForget: () => void;
  onQuotaChange: () => Promise<void>;
  record: StoredTask;
}) {
  const [task, setTask] = useState<DownloadTaskResponse>();
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);
  const [isVisible, setIsVisible] = useState(() => document.visibilityState === 'visible');
  const [isCancelling, setIsCancelling] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const terminal = task ? isTerminalTask(task) : false;

  useEffect(() => {
    const handleVisibility = () => setIsVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  useEffect(() => {
    if (terminal) return;
    const abortController = new AbortController();
    const baseDelay = isVisible ? VISIBLE_POLL_MS : HIDDEN_POLL_MS;
    const pollDelay =
      !task && consecutiveFailures === 0
        ? 0
        : Math.min(baseDelay * 2 ** consecutiveFailures, MAX_POLL_MS);
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/tasks/${record.taskId}`, {
          signal: abortController.signal,
        });
        const result = (await response.json()) as DownloadTaskResponse | DownloadApiErrorResponse;
        if (response.status === 401) {
          onForget();
          return;
        }
        if (!response.ok || !('status' in result)) throw new Error('Task poll failed');
        if (result.status === 'expired') {
          onForget();
          return;
        }
        setTask(result);
        setConsecutiveFailures(0);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setConsecutiveFailures((current) => current + 1);
      }
    }, pollDelay);

    return () => {
      window.clearTimeout(timer);
      abortController.abort();
    };
  }, [consecutiveFailures, isVisible, onForget, record, task, terminal]);

  useEffect(() => {
    if (task?.status !== 'completed') return;
    const remainingMs = task.expiresInSeconds * 1_000;
    if (remainingMs <= 0) {
      onForget();
      return;
    }
    const timer = window.setTimeout(onForget, Math.min(remainingMs, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [onForget, task]);

  useEffect(() => {
    if (task && isTerminalTask(task)) void onQuotaChange();
  }, [onQuotaChange, task]);

  async function cancelTask() {
    if (!task?.canCancel || isCancelling) return;
    setIsCancelling(true);
    setActionError(undefined);
    try {
      const response = await fetch(`/api/tasks/${record.taskId}`, {
        method: 'DELETE',
      });
      const result = (await response.json()) as DownloadTaskResponse | DownloadApiErrorResponse;
      if (!response.ok || !('status' in result)) {
        setActionError('error' in result ? result.error.message : '任务取消失败，请稍后重试。');
        return;
      }
      setTask(result);
    } catch {
      setActionError('任务取消失败，请检查网络后重试。');
    } finally {
      setIsCancelling(false);
    }
  }

  if (!task) {
    return (
      <div className="task-message is-processing" aria-live="polite">
        <Spin size="small" />
        <strong>正在恢复任务状态</strong>
        <span>正在安全读取本机保存的任务。</span>
      </div>
    );
  }

  return (
    <TaskStatusView
      actionError={actionError}
      consecutiveFailures={consecutiveFailures}
      isCancelling={isCancelling}
      onCancel={() => void cancelTask()}
      task={task}
    />
  );
}

function TaskStatusView({
  actionError,
  consecutiveFailures,
  isCancelling,
  onCancel,
  task,
}: {
  actionError: string | undefined;
  consecutiveFailures: number;
  isCancelling: boolean;
  onCancel: () => void;
  task: DownloadTaskResponse;
}) {
  switch (task.status) {
    case 'completed':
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
    case 'failed':
    case 'cancelled':
      return (
        <Alert
          className="task-message"
          description={
            <>
              <span>{task.error.message}</span>
              <code>错误码：{task.error.code}</code>
            </>
          }
          showIcon
          title={task.status === 'cancelled' ? '任务已取消' : '任务失败'}
          type={task.status === 'cancelled' ? 'info' : 'error'}
        />
      );
    case 'expired':
      return (
        <div className="task-message">
          <strong>下载文件已过期</strong>
          <span>文件已按计划清理，请重新创建任务。</span>
        </div>
      );
    case 'queued':
      return (
        <ProcessingTaskMessage
          actionError={actionError}
          canCancel={task.canCancel}
          consecutiveFailures={consecutiveFailures}
          detail={`队列第 ${task.queuePosition} 位`}
          isCancelling={isCancelling}
          label="任务正在排队"
          maxAttempts={task.maxAttempts}
          attempt={task.attempt}
          onCancel={onCancel}
        />
      );
    case 'downloading':
      return (
        <ProcessingTaskMessage
          actionError={actionError}
          canCancel={task.canCancel}
          consecutiveFailures={consecutiveFailures}
          detail={`已下载 ${formatBytes(task.downloadedBytes)}`}
          isCancelling={isCancelling}
          label="正在下载视频"
          maxAttempts={task.maxAttempts}
          attempt={task.attempt}
          onCancel={onCancel}
          progressPercent={task.progressPercent}
        />
      );
    case 'merging':
      return (
        <ProcessingTaskMessage
          actionError={actionError}
          canCancel={task.canCancel}
          consecutiveFailures={consecutiveFailures}
          detail={`已处理 ${formatBytes(task.downloadedBytes)}`}
          isCancelling={isCancelling}
          label="正在无损合并 MP4"
          maxAttempts={task.maxAttempts}
          attempt={task.attempt}
          onCancel={onCancel}
        />
      );
  }
}

function ProcessingTaskMessage({
  actionError,
  attempt,
  canCancel,
  consecutiveFailures,
  detail,
  isCancelling,
  label,
  maxAttempts,
  onCancel,
  progressPercent,
}: {
  actionError: string | undefined;
  attempt: number;
  canCancel: boolean;
  consecutiveFailures: number;
  detail: string;
  isCancelling: boolean;
  label: string;
  maxAttempts: number;
  onCancel: () => void;
  progressPercent?: number;
}) {
  return (
    <div className="task-message is-processing" aria-live="polite">
      <Spin size="small" />
      <strong>{label}</strong>
      <span>{detail}</span>
      <span className="attempt-label">
        第 {attempt}/{maxAttempts} 次尝试
      </span>
      {progressPercent === undefined ? null : <Progress percent={progressPercent} size="small" />}
      {consecutiveFailures > 0 ? (
        <span className="poll-warning">状态连接中断，正在自动退避重试。</span>
      ) : null}
      {actionError ? <span className="action-error">{actionError}</span> : null}
      {canCancel ? (
        <Button danger loading={isCancelling} onClick={onCancel} size="small">
          取消任务
        </Button>
      ) : null}
    </div>
  );
}

function isTerminalTask(task: DownloadTaskResponse): boolean {
  return ['completed', 'failed', 'cancelled', 'expired'].includes(task.status);
}

function readStoredTasks(): StoredTask[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TASK_STORAGE_KEY) ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return tasksFromDay(parsed.filter(isStoredTask), shanghaiDay(Date.now()));
  } catch {
    return [];
  }
}

function tasksFromDay(tasks: StoredTask[], day: string): StoredTask[] {
  return tasks
    .filter((task) => shanghaiDay(task.createdAt) === day)
    .map(({ createdAt, taskId, title, videoId }) => ({
      createdAt,
      taskId,
      title,
      videoId,
    }))
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, MAX_LOCAL_TASKS);
}

function isStoredTask(value: unknown): value is StoredTask {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.createdAt === 'number' &&
    typeof record.taskId === 'string' &&
    typeof record.title === 'string' &&
    typeof record.videoId === 'string'
  );
}

function rememberTask(tasks: StoredTask[], task: StoredTask): StoredTask[] {
  return [task, ...tasks.filter((existing) => existing.taskId !== task.taskId)]
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, MAX_LOCAL_TASKS);
}

function shanghaiDay(timestamp: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
  }).format(new Date(timestamp));
}

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '大小未知';
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / 1_024 / 1_024).toFixed(bytes >= 100 * 1_024 * 1_024 ? 0 : 1)} MB`;
}

function formatQuotaBytes(bytes: number): string {
  if (bytes < 1_024 ** 3) return formatBytes(bytes);
  return `${Number((bytes / 1_024 ** 3).toFixed(1))} GB`;
}
