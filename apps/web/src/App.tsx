import { Button, ConfigProvider } from 'antd';

const stages = [
  { label: '链接', detail: '接收公开视频地址' },
  { label: '解析', detail: '校验来源与画质' },
  { label: '下载', detail: '生成临时 MP4' },
] as const;

export function App() {
  return (
    <ConfigProvider
      theme={{
        token: {
          borderRadius: 4,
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
          <span className="build-label">工程基线 · Task 01</span>
        </header>

        <section className="hero" aria-labelledby="page-title">
          <p className="eyebrow">PUBLIC VIDEO / TEMPORARY DELIVERY</p>
          <h1 id="page-title">
            把公开微博视频，
            <span>变成一个可保存的文件。</span>
          </h1>
          <p className="hero-copy">
            运行环境已经就绪。下一步将接入安全链接解析、单任务下载和 30 分钟临时交付。
          </p>
          <div className="hero-actions">
            <Button type="primary" size="large" href="/api/health/live" target="_blank">
              查看服务状态
            </Button>
            <p>当前页面不接受链接，避免误导为已上线功能。</p>
          </div>
        </section>

        <section className="transfer-rail" aria-labelledby="rail-title">
          <div className="rail-heading">
            <p id="rail-title">交付路径</p>
            <span>FOUNDATION READY</span>
          </div>
          <ol>
            {stages.map((stage, index) => (
              <li key={stage.label}>
                <span className="station-index">{String(index + 1).padStart(2, '0')}</span>
                <div>
                  <strong>{stage.label}</strong>
                  <p>{stage.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <footer>
          <span>video.ifnet.top</span>
          <p>仅用于自己拥有权利或获授权保存的公开内容。</p>
        </footer>
      </main>
    </ConfigProvider>
  );
}
