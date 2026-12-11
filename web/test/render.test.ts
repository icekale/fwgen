// 各个视图的渲染冒烟测试：用服务端渲染把组件树跑一遍，确认模板在各种状态下都不会抛错，
// 并且关键内容出现在输出里。交互（点击、输入）不在这里覆盖。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import {
  ASU_URL,
  asuOverviewFixture,
  installFetch,
  installLocation,
  installMeta,
  installStorage,
  overviewFixture,
} from './helpers';

type State = typeof import('../src/state');
type Build = typeof import('../src/build');
type I18n = typeof import('../src/i18n');
type Nav = typeof import('../src/nav');

const HASH = 'abcdef0123456789';

let state: State;
let build: Build;
let i18n: I18n;
let nav: Nav;
let App: (typeof import('../src/App.vue'))['default'];

async function render(): Promise<string> {
  return renderToString(createSSRApp(App));
}

/** 选中一个机型，并等它的 profiles 和包索引经由正常的加载流程到位。 */
async function withDevice(target: string, id: string): Promise<void> {
  state.overview.value = overviewFixture();
  state.form.version = '25.12.2';
  state.form.device = { target, id, title: id };
  await vi.waitFor(() => {
    expect(state.pkgIndex.value).not.toBeNull();
    expect(state.devices.value.length).toBeGreaterThan(0);
  });
}

const withX86 = (): Promise<void> => withDevice('x86/64', 'generic');

const doneResponse = {
  status: 200,
  detail: 'done',
  imagebuilder_status: 'done',
  request_hash: HASH,
  bin_dir: HASH,
  id: 'generic',
  target: 'x86/64',
  version_number: '25.12.2',
  version_code: 'r38135-0c4cd0f9920a',
  build_at: '2026-12-11T07:03:10.000Z',
  expires_at: '2026-12-12T07:03:10.000Z',
  titles: [{ title: 'Generic x86/64' }],
  images: [
    { name: 'fw-squashfs-combined-efi.img.gz', type: 'combined-efi', filesystem: 'squashfs', sha256: 'a'.repeat(64), size: 123456789 },
    { name: 'fw-squashfs-combined.vmdk', type: 'combined', filesystem: 'squashfs', sha256: 'b'.repeat(64) },
  ],
  manifest: { 'base-files': '1688', 'luci-app-ttyd': '26.298' },
  stdout: 'make image ok',
  stderr: 'some warning',
};

beforeEach(async () => {
  installMeta(installFetch());
  installStorage();
  installLocation();
  vi.stubGlobal('document', { title: '', documentElement: { lang: '' } });
  vi.stubGlobal('window', { scrollTo: () => {}, addEventListener: () => {}, removeEventListener: () => {} });
  vi.resetModules();
  state = await import('../src/state');
  build = await import('../src/build');
  i18n = await import('../src/i18n');
  nav = await import('../src/nav');
  App = (await import('../src/App.vue')).default;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('administration page', () => {
  it('is linked from the footer only where the site has one', async () => {
    state.overview.value = overviewFixture();
    let html = await render();
    expect(html).not.toContain('href="#/admin"');
    // 右上角的入口叫「本站令牌」，免得和 GitHub 令牌混在一起。
    expect(html).toContain('本站令牌');
    expect(html).not.toContain('访问令牌');

    state.overview.value = { ...overviewFixture(), admin: { enabled: true } };
    html = await render();
    expect(html).toContain('href="#/admin"');
  });

  it('asks for the password first, then lists the tokens', async () => {
    const admin = await import('../src/admin');
    state.overview.value = { ...overviewFixture(), admin: { enabled: true } };
    admin.adminOpen.value = true;
    let html = await render();
    expect(html).toContain('<h2>令牌管理</h2>');
    expect(html).toContain('id="admin-password"');
    expect(html).toContain('FWGEN_ADMIN_PASSWORD');
    expect(html).not.toContain('创建令牌');
    // 管理页面上没有定制表单，也不再显示去管理页面的链接。
    expect(html).not.toContain('先选择机型');
    expect(html).not.toContain('href="#/admin"');

    Object.assign(admin.admin, {
      signedIn: true,
      allowFiles: false,
      tokenRequired: true,
      tokens: [
        { id: 'a'.repeat(16), name: 'alice', builds_per_hour: 5, files: true, created: '2026-12-11T10:00:00.000Z', disabled: false, last_used: '2026-12-11T11:00:00.000Z' },
        { id: 'b'.repeat(16), name: 'bob', files: false, created: '2026-12-10T10:00:00.000Z', disabled: true },
        { id: 'c'.repeat(16), name: 'carol', files: false, created: '2026-12-09T10:00:00.000Z', disabled: false, expires: '2020-01-01T00:00:00.000Z' },
      ],
      configured: [{ name: 'env-1', source: 'env', files: true }],
      created: { name: 'alice', token: 'f'.repeat(48) },
    });
    html = await render();
    expect(html).not.toContain('id="admin-password"');
    expect(html).toContain('令牌「alice」已创建');
    expect(html).toContain('f'.repeat(48));
    expect(html).toContain('已创建的令牌（3）');
    for (const text of ['有效', '已停用', '已过期', '还没用过', '不过期', '启用', '停用', '删除']) expect(html, text).toContain(text);
    expect(html).toContain('FWGEN_TOKEN_REQUIRED');
    expect(html).toContain('勾了也暂时用不了');
    expect(html).toContain('配置文件里的令牌');
    expect(html).toContain('<td>FWGEN_TOKENS</td>');

    // 关掉「刚创建」的提示之后，令牌不再出现在页面上。
    admin.admin.created = null;
    expect(await render()).not.toContain('f'.repeat(48));
  });
});

describe('form view', () => {
  it('shows a loading state before the overview arrives', async () => {
    state.overviewLoading.value = true;
    const html = await render();
    expect(html).toContain('加载中');
    expect(html).not.toContain('构建固件');
  });

  it('shows the connection error with a retry button', async () => {
    state.overviewError.value = 'connection refused';
    const html = await render();
    expect(html).toContain('无法连接服务器：connection refused');
    expect(html).toContain('重试');
  });

  it('asks for a device before showing the options', async () => {
    state.overview.value = overviewFixture();
    state.form.version = '25.12.2';
    const html = await render();
    expect(html).toContain('Test Site');
    expect(html).toContain('先选择机型');
    expect(html).toContain('<option value="25.12.2"');
    expect(html).not.toContain('出厂软件包');
    expect(html).not.toContain('构建固件');
  });

  it('renders every section for an x86 device on the self-hosted backend', async () => {
    await withX86();
    const html = await render();
    for (const text of [
      'Generic x86/64',
      '6.12.103',
      'r38135-0c4cd0f9920a',
      '出厂软件包',
      'kmod-e1000',
      // 插件一次只列一个分类，默认是第一个。
      'UPnP 端口自动映射',
      '系统工具',
      '代理插件',
      '后台地址',
      '根分区大小',
      '镜像选项',
      'Legacy BIOS',
      '首次启动脚本',
      '自定义文件包',
      '该功能需要有效的本站令牌',
      '构建固件',
      '追加 0 个包，去除 0 个包',
    ]) {
      expect(html, text).toContain(text);
    }
    // 索引里没有的插件不显示。
    expect(html).not.toContain('luci-app-samba4');
    expect(html).not.toContain('请先修正以下问题');
    // 别的分类的插件要切过去才列出来。
    expect(html).not.toContain('luci-app-ttyd');
  });

  it('lists one add-on category at a time, or the matches of a search', async () => {
    await withX86();
    nav.pkgGroup.value = 'system';
    let html = await render();
    expect(html).toContain('网页终端');
    expect(html).not.toContain('luci-app-upnp');

    nav.pkgGroup.value = 'proxy';
    expect(await render()).toContain('PassWall');
    nav.pkgGroup.value = 'themes';
    expect(await render()).toContain('luci-theme-argon');

    // 搜索不看当前分类。
    nav.pkgQuery.value = 'ttyd';
    html = await render();
    expect(html).toContain('网页终端');
    expect(html).toContain('找到 1 个插件');
    expect(html).not.toContain('luci-theme-argon');

    nav.pkgQuery.value = 'no-such-addon';
    expect(await render()).toContain('常用插件里没有匹配的');
  });

  it('shows what is selected in every category, with the count on its pill', async () => {
    await withX86();
    state.form.selected.push('luci-app-ttyd');
    state.form.themes.push('luci-theme-argon');
    const html = await render();
    expect(html).toContain('已选插件');
    expect(html).toContain('aria-label="取消 网页终端"');
    expect(html).toMatch(/系统工具 <span class="pill-count">1<\/span>/);
    // 勾了主题才出现默认主题的选择。
    expect(html).toContain('id="default-theme"');
  });

  it('opens on the device step and marks the steps that need fixing', async () => {
    await withX86();
    let html = await render();
    expect(html).toMatch(/<button type="button" class="on done step" aria-current="step">.*?机型/);
    expect(html).not.toContain('处需要修正');

    Object.assign(state.form, { hostname: 'bad host', imgBoot: [] });
    nav.goTab('system');
    html = await render();
    expect(html).toMatch(/class="[^"]*\bon\b[^"]*\bbad\b[^"]*step"[^>]*aria-current="step"/);
    expect(html.match(/1 处需要修正/g)).toHaveLength(2);
    // 提交栏里的每个问题都能点过去。
    expect(html).toMatch(/<li><button type="button" class="link">只能包含字母、数字和连字符/);
    // 最后一个分区没有「下一步」。
    expect(html).toContain('下一步');
    nav.goTab('advanced');
    expect(await render()).not.toContain('下一步');
  });

  it('reflects selections, the generated script and validation errors', async () => {
    await withX86();
    Object.assign(state.form, { lanIp: '192.168.5.1', hostname: 'bad host', https: true });
    state.form.selected.push('luci-app-ttyd');
    state.form.removedDefaults.push('kmod-e1000');
    const html = await render();
    expect(html).toContain('追加 3 个包，去除 1 个包');
    expect(html).toContain('uci set network.lan.ipaddr=&#39;192.168.5.1&#39;');
    expect(html).toContain('只能包含字母、数字和连字符');
    expect(html).toContain('请先修正以下问题');
  });

  it('hides x86-only and partition options for a NAND router', async () => {
    await withDevice('qualcommax/ipq807x', 'xiaomi_ax3600');
    const html = await render();
    expect(html).toContain('Xiaomi AX3600');
    expect(html).toContain('ipq-wifi-xiaomi_ax3600');
    expect(html).not.toContain('镜像选项');
    expect(html).not.toContain('根分区大小');
    expect(html).not.toContain('代理插件');
  });

  it('enables the upload control for a trusted request', async () => {
    await withX86();
    state.overview.value = overviewFixture({ trusted: true });
    const html = await render();
    expect(html).toContain('选择文件');
    expect(html).not.toContain('该功能需要有效的本站令牌');
  });

  it('hides self-hosted extensions on the official ASU', async () => {
    await withX86();
    state.form.backend = 'asu';
    await vi.waitFor(() => expect(state.asuOverview.value).toEqual(asuOverviewFixture));
    const html = await render();
    expect(html).toContain('官方 ASU 只支持官方源里的软件包');
    // 根分区大小官方 ASU 也支持，其余镜像选项是自建后端的扩展。
    expect(html).toContain('<h2>镜像选项</h2>');
    expect(html).not.toContain('Legacy BIOS');
    expect(html).not.toContain('<h2>自定义文件包</h2>');
    expect(html).toContain('上限 4096 MB');
    expect(html).toContain('构建固件');
  });

  it('hides the backend switch when no ASU is configured', async () => {
    await withX86();
    state.overview.value = overviewFixture({}, false);
    const html = await render();
    expect(html).not.toContain('name="backend"');
    expect(html).toContain('<h2>镜像选项</h2>');
  });

  it('renders in English', async () => {
    await withX86();
    i18n.locale.value = 'en';
    nav.pkgGroup.value = 'system';
    const html = await render();
    expect(html).toContain('Build firmware');
    expect(html).toContain('Web terminal');
    expect(html).toContain('Preinstalled packages');
    expect(html).not.toContain('构建固件');
  });

  it('shows submit errors next to the build button', async () => {
    await withX86();
    build.build.submitError = { status: 429, detail: 'rate limited', retryAfter: 90 };
    expect(await render()).toContain('请求过于频繁，请在 90 秒后重试');
    build.build.submitError = { status: 401, detail: 'token required' };
    expect(await render()).toContain('需要有效的本站令牌');
    build.build.submitError = { status: 529, detail: 'full' };
    expect(await render()).toContain('构建队列已满');
    build.build.submitError = { status: 400, detail: 'Unsupported profile: foo' };
    expect(await render()).toContain('Unsupported profile: foo');
    build.build.submitError = { status: 0, detail: 'Failed to fetch' };
    expect(await render()).toContain('网络错误：Failed to fetch');
  });
});

describe('build views', () => {
  beforeEach(async () => {
    await withX86();
    build.build.hash = HASH;
    build.build.kind = 'self';
  });

  it('shows the queue position and the live log while running', async () => {
    build.build.phase = 'running';
    build.build.response = { status: 202, detail: 'queued', imagebuilder_status: 'queued', queue_position: 2 };
    build.build.log = 'Downloading ImageBuilder…';
    const html = await render();
    expect(html).toContain('正在构建');
    expect(html).toContain('排在第 2 位');
    expect(html).toContain('Downloading ImageBuilder…');
    expect(html).not.toContain('构建固件');
    // 构建页不显示后端切换。
    expect(html).not.toContain('name="backend"');
  });

  it('marks the current stage', async () => {
    build.build.phase = 'running';
    build.build.response = { status: 202, detail: 'started', imagebuilder_status: 'building_image' };
    const html = await render();
    expect(html).toMatch(/class="current"[^>]*aria-current="step"[^>]*>\s*<span class="stage-label">生成镜像/);
  });

  it('explains the missing live log for ASU builds', async () => {
    build.build.phase = 'running';
    build.build.kind = 'asu';
    build.build.response = { status: 202, detail: 'started', imagebuilder_status: 'init' };
    const html = await render();
    expect(html).toContain('官方 ASU 不提供实时日志');
    expect(html).not.toContain('等待日志输出');
  });

  it('lists images with download links, hashes, manifest and logs when done', async () => {
    build.build.phase = 'done';
    build.build.response = doneResponse;
    build.build.summary = { lanIp: '192.168.5.1', passwordSet: true, deviceTitle: 'Generic x86/64', at: 0 };
    const html = await render();
    for (const text of [
      '构建完成',
      'fw-squashfs-combined-efi.img.gz',
      `href="/store/${HASH}/fw-squashfs-combined-efi.img.gz"`,
      'a'.repeat(64),
      '118 MB',
      'UEFI 引导的整盘镜像',
      'VMware / ESXi 磁盘',
      '已安装的软件包（2）',
      'make image ok',
      'some warning',
      'http://192.168.5.1',
      '密码为你设置的密码',
      '下载有效期至',
      '重新定制',
    ]) {
      expect(html, text).toContain(text);
    }
  });

  it('links ASU results to the ASU store and omits self-hosted extras', async () => {
    build.build.phase = 'done';
    build.build.kind = 'asu';
    build.build.response = { ...doneResponse, expires_at: undefined };
    const html = await render();
    expect(html).toContain(`href="${ASU_URL}/store/${HASH}/fw-squashfs-combined-efi.img.gz"`);
    expect(html).not.toContain('下载有效期至');
    expect(html).toContain('固件默认地址');
  });

  it('shows the failure reason and logs, with retry only when the request is known', async () => {
    build.build.phase = 'failed';
    build.build.response = { status: 500, detail: 'Impossible package selection: foo', stderr: 'ERROR: unable to select packages' };
    let html = await render();
    expect(html).toContain('构建失败');
    expect(html).toContain('Impossible package selection: foo');
    expect(html).toContain('ERROR: unable to select packages');
    expect(html).toContain('返回定制');
    expect(html).not.toContain('重新构建');

    build.build.lastRequest = { version: '25.12.2', target: 'x86/64', profile: 'generic', packages: [], diff_packages: false };
    html = await render();
    expect(html).toContain('重新构建');
  });

  it('falls back to the live log when a failure carries no logs', async () => {
    build.build.phase = 'failed';
    build.build.response = { status: 500, detail: 'server restarted' };
    build.build.log = 'last lines before the crash';
    expect(await render()).toContain('last lines before the crash');
  });

  it('explains an unknown build', async () => {
    build.build.phase = 'notfound';
    const html = await render();
    expect(html).toContain('找不到这个构建');
    expect(html).toContain('返回定制');
  });

  it('escapes server-provided text', async () => {
    build.build.phase = 'failed';
    build.build.response = { status: 500, detail: '<img src=x onerror=alert(1)>', stderr: '<script>alert(1)</script>' };
    const html = await render();
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('additions', () => {
  it('lists the recent builds of this browser on the first step, and nothing when there are none', async () => {
    state.overview.value = overviewFixture();
    expect(await render()).not.toContain('最近的构建');
    localStorage.setItem(
      'fwgen.builds',
      JSON.stringify({
        [`self:${HASH}`]: { lanIp: '', passwordSet: false, deviceTitle: 'Generic <x86>', at: Date.now(), version: '25.12.2' },
      }),
    );
    build.loadRecentBuilds();
    const html = await render();
    expect(html).toContain('最近的构建');
    expect(html).toContain(`href="#/build/self/${HASH}"`);
    expect(html).toContain('Generic &lt;x86&gt;');
    expect(html).toContain('25.12.2 · 自建后端');
  });

  it('uses the English site title in English, and falls back to the default one', async () => {
    state.overview.value = { ...overviewFixture(), site: { title: '测试站', title_en: 'Test Firmware Builder', notice: '' } };
    state.form.version = '25.12.2';
    expect(await render()).toContain('<h1>测试站</h1>');
    i18n.locale.value = 'en';
    expect(await render()).toContain('<h1>Test Firmware Builder</h1>');
    state.overview.value = { ...overviewFixture(), site: { title: '测试站', notice: '' } };
    expect(await render()).toContain('<h1>测试站</h1>');
  });

  it('warns about snapshot versions', async () => {
    state.overview.value = { ...overviewFixture(), versions: ['25.12.2', '25.12-SNAPSHOT'] };
    state.form.version = '25.12.2';
    expect(await render()).not.toContain('快照版本每天重新编译');
    state.form.version = '25.12-SNAPSHOT';
    const html = await render();
    expect(html).toContain('<option value="25.12-SNAPSHOT"');
    expect(html).toContain('快照版本每天重新编译');
  });

  it('offers package suggestions and the settings tools', async () => {
    await withX86();
    const html = await render();
    expect(html).toContain('id="custom-packages"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('id="pkg-suggestions"');
    expect(html).toContain('保存与分享配置');
    expect(html).toContain('导出文件');
    expect(html).toContain('生成分享链接');
    // 没有自定义脚本时不出现「带上脚本」的勾选。
    expect(html).not.toContain('链接里带上自定义首次启动脚本');
    state.form.customScript = 'echo hi';
    expect(await render()).toContain('链接里带上自定义首次启动脚本');
  });

  it('shows the settings tools before a device is chosen, so a file can be imported first', async () => {
    state.overview.value = overviewFixture();
    state.form.version = '25.12.2';
    const html = await render();
    expect(html).toContain('导入文件');
    expect(html).not.toContain('构建固件');
  });

  it('explains what an import did, and warns about an imported script', async () => {
    await withX86();
    state.applyConfig({ lanIp: '10.0.0.1', customScript: 'echo hi' }, 'link');
    let html = await render();
    expect(html).toContain('已套用分享链接中的配置');
    expect(html).toContain('密码类选项不包含在配置里');
    expect(html).toContain('以 root 身份执行');
    expect(html).toContain('撤销');

    state.applyConfig({ version: '23.05.4' }, 'file');
    html = await render();
    expect(html).toContain('已导入文件中的配置');
    expect(html).toContain('版本 23.05.4 本站没有');
    expect(html).not.toContain('以 root 身份执行');

    state.applyConfig(null, 'link');
    html = await render();
    expect(html).toContain('分享链接无效或不完整');
    expect(html).not.toContain('密码类选项不包含在配置里');

    state.dismissImport();
    expect(await render()).not.toContain('分享链接无效或不完整');
  });

  it('asks for verification only when the server requires it of this visitor', async () => {
    await withX86();
    expect(await render()).not.toContain('<strong>人机验证</strong>');

    state.overview.value = overviewFixture({ captcha: { provider: 'turnstile', site_key: 'k' } });
    let html = await render();
    expect(html).toContain('<strong>人机验证</strong>');
    expect(html).toContain('请先完成人机验证');

    state.overview.value = overviewFixture({ captcha: { provider: 'turnstile', site_key: 'k' }, trusted: true });
    html = await render();
    expect(html).not.toContain('<strong>人机验证</strong>');
    expect(html).not.toContain('请先完成人机验证');
  });

  it('offers GitHub Actions as a backend only where the site enables it', async () => {
    await withX86();
    expect(await render()).not.toContain('GitHub Actions');

    state.overview.value = { ...overviewFixture(), github: { enabled: true } };
    let html = await render();
    expect(html).toContain('<input type="radio" name="backend" value="github">');
    expect(html).not.toContain('用的是你账号的 Actions 额度');

    // 选了但还没连接：说明、连接按钮，提交被拦下。
    state.form.backend = 'github';
    html = await render();
    expect(html).toContain('用的是你账号的 Actions 额度');
    expect(html).toContain('连接 GitHub');
    expect(html).toContain('请先连接 GitHub');
    // 镜像选项这个后端也支持，文件包不支持。
    expect(html).toContain('Legacy BIOS');
    expect(html).not.toContain('<h2>自定义文件包</h2>');

    state.setGithub({ token: 't', login: 'alice', owner: 'alice', repo: 'fw', branch: 'main', private: false, created: false });
    html = await render();
    expect(html).toContain('已连接仓库 alice/fw。');
    expect(html).toContain('这个仓库是公开的');
    expect(html).not.toContain('请先连接 GitHub');
    expect(html).not.toContain('请先修正以下问题');
  });

  it('downloads from the repository the build ran in, and asks for the token when it is missing', async () => {
    await withX86();
    // 现在连的是另一个仓库。
    state.setGithub({ token: 't', login: 'alice', owner: 'alice', repo: 'other', branch: 'main', private: true, created: false });
    build.build.hash = HASH;
    build.build.kind = 'github';
    build.build.repo = { owner: 'alice', repo: 'fw' };
    build.build.phase = 'done';
    build.build.response = { ...doneResponse, bin_dir: 'fwgen-0123456789abcdef' };
    let html = await render();
    expect(html).toContain('href="https://github.com/alice/fw/releases/download/fwgen-0123456789abcdef/');
    expect(html).not.toContain('github.com/alice/other/');

    build.build.phase = 'unauthorized';
    html = await render();
    expect(html).toContain('GitHub 没有接受当前的令牌');
    expect(html).toContain('仓库：alice/fw');

    state.setGithub(null);
    html = await render();
    expect(html).toContain('连接 GitHub 之后才能查看');
    expect(html).not.toContain('GitHub 没有接受当前的令牌');
  });

  it('points to the run on GitHub while building there and when it fails', async () => {
    await withX86();
    state.setGithub({ token: 't', login: 'alice', owner: 'alice', repo: 'fw', branch: 'main', private: true, created: false });
    build.build.hash = HASH;
    build.build.kind = 'github';
    build.build.phase = 'running';
    build.build.response = { status: 202, detail: 'in_progress', imagebuilder_status: 'building_image', log_url: 'https://github.com/alice/fw/actions/runs/7' };
    let html = await render();
    expect(html).toContain('这里不显示实时日志');
    expect(html).toContain('href="https://github.com/alice/fw/actions/runs/7"');
    expect(html).not.toContain('等待日志输出');

    build.build.phase = 'failed';
    build.build.response = { status: 500, detail: 'The image build failed', log_url: 'https://github.com/alice/fw/actions/runs/7' };
    html = await render();
    expect(html).toContain('The image build failed');
    expect(html).toContain('在 GitHub 上查看这次运行');

    build.build.phase = 'done';
    build.build.response = { ...doneResponse, bin_dir: 'fwgen-0123456789abcdef', log_url: 'https://github.com/alice/fw/actions/runs/7' };
    html = await render();
    expect(html).toContain('href="https://github.com/alice/fw/releases/download/fwgen-0123456789abcdef/fw-squashfs-combined-efi.img.gz"');
    expect(html).toContain('下载前要先在这个浏览器里登录 GitHub');
  });

  it('explains a rejected verification next to the build button', async () => {
    await withX86();
    build.build.submitError = { status: 403, detail: 'Verification required', captcha: true };
    const html = await render();
    expect(html).toContain('人机验证未通过或已过期');
    expect(html).not.toContain('没有权限');
  });

  it('counts the problems in the collapsible list above the build button', async () => {
    await withX86();
    Object.assign(state.form, { hostname: 'bad host', lanIp: '999.1.1.1' });
    const html = await render();
    expect(html).toMatch(/<details class="blockers" open[^>]*>/);
    expect(html).toContain('2 项');
  });

  it('offers a finish notification on the progress page, disabled where unsupported', async () => {
    await withX86();
    build.build.hash = HASH;
    build.build.phase = 'running';
    build.build.response = { status: 202, detail: 'started', imagebuilder_status: 'init' };
    const html = await render();
    expect(html).toContain('完成后通知我');
    // 测试环境里没有 Notification。
    expect(html).toContain('当前浏览器不支持通知');
    expect(html).toMatch(/<input type="checkbox"[^>]*disabled/);
  });
});
