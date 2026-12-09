/**
 * Windows 本地 API 契约测试（node:test，零依赖）
 *
 * 背景：桌面端的前端与本地服务是「手写两份、靠约定对齐」的，字段名漂移过一次
 * （搜索读 `query` 而前端发 `wd`，详情把 `source` 当 key 用），导致搜索永远空、详情 400。
 * 这里用真实的前端请求形态把契约钉住，避免同类问题再回归。
 *
 *   node --test windows/local-api-server.test.mjs
 *
 * 出网请求全部用桩替代（不依赖外网），所以 CI 里也能跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalServer } from './local-api-server.mjs';

/** 测试文件所在目录：npm test 的 cwd 是 windows/，命令行在仓库根 —— 不能用 process.cwd() */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** CMS 采集接口的搜索响应（最小可用结构） */
const CMS_SEARCH_XML = `<?xml version="1.0" encoding="utf-8"?>
<rss version="5.1"><list page="1" pagecount="1" pagesize="20" recordcount="1">
<video><id>101</id><name>测试影片</name><pic>https://img.example.com/101.jpg</pic>
<type>剧情</type><year>2024</year><area>大陆</area><note>HD</note></video>
</list></rss>`;

/** 成人内容夹具：用于验证 filterAdult */
const CMS_SEARCH_ADULT_XML = `<?xml version="1.0" encoding="utf-8"?>
<rss version="5.1"><list page="1" pagecount="1" pagesize="20" recordcount="1">
<video><id>202</id><name>成人测试</name><pic>https://img.example.com/202.jpg</pic>
<type>伦理片</type><year>2024</year><area>日本</area><note>HD</note></video>
</list></rss>`;

/** CMS 采集接口的详情响应 */
const CMS_DETAIL_XML = `<?xml version="1.0" encoding="utf-8"?>
<rss version="5.1"><list page="1" pagecount="1" pagesize="20" recordcount="1">
<video><id>101</id><name>测试影片</name><pic>https://img.example.com/101.jpg</pic>
<type>剧情</type><year>2024</year><note>HD</note><des>简介</des>
<dl><dd flag="m3u8">第1集$https://93.184.216.34/hls/index.m3u8#第2集$https://93.184.216.34/hls/2.m3u8</dd></dl>
</video></list></rss>`;

/** 带 RESOLUTION 的 master playlist，供画质探测 */
const M3U8_TEXT = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720
720/index.m3u8
`;

/** 出网桩：按 URL 返回上面的夹具；未覆盖的 URL 直接 404，避免测试偷偷联网 */
function installFetchStub() {
  const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
    const url = String(typeof input === 'string' ? input : input?.url || input);
    if (url.includes('/api.php/provide/vod') && url.includes('ac=videolist') && url.includes('ids=101')) {
      return new Response(CMS_DETAIL_XML, {
        status: 200,
        headers: { 'content-type': 'application/xml; charset=utf-8' },
      });
    }
    if (url.includes('adult=1')) {
      return new Response(CMS_SEARCH_ADULT_XML, {
        status: 200,
        headers: { 'content-type': 'application/xml; charset=utf-8' },
      });
    }
    if (url.includes('/api.php/provide/vod')) {
      return new Response(CMS_SEARCH_XML, {
        status: 200,
        headers: { 'content-type': 'application/xml; charset=utf-8' },
      });
    }
    if (url.includes('.m3u8')) {
      return new Response(M3U8_TEXT, {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    if (url.includes('/media.mp4')) {
      const body = 'A'.repeat(4096);
      const range = init?.headers?.Range || init?.headers?.range;
      if (typeof range === 'string') {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Number(m[2]) : body.length - 1;
          const slice = body.slice(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'accept-ranges': 'bytes',
              'content-range': `bytes ${start}-${end}/${body.length}`,
              'content-length': String(slice.length),
            },
          });
        }
      }
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-length': String(body.length),
        },
      });
    }
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  return () => {
    globalThis.fetch = realFetch;
  };
}

/** 启动一个监听随机端口的本地服务 */
async function startServer(options = {}) {
  const server = createLocalServer({ wwwDir: path.join(HERE, 'www'), ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const request = (pathname, { method = 'GET', body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request(
        `${base}${pathname}`,
        {
          method,
          headers: {
            ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf-8'),
            })
          );
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });

  return {
    base,
    request,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 本地缓存目录（/api/local-file 的围栏根）：测试用系统临时目录，别污染用户 Videos\QTV */
function makeDownloadDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qtv-downloads-'));
  return dir;
}

/** 前端 POST→GET 补丁的真实形态：base64 __body */
function patchedQuery(body) {
  const b64 = Buffer.from(JSON.stringify(body), 'utf-8').toString('base64');
  return `__bodyEnc=1&__body=${encodeURIComponent(b64)}`;
}

const SOURCE = { key: 's1', name: '测试源', url: 'https://93.184.216.34/api.php/provide/vod' };

test('本地 API 契约', async (t) => {
  const restoreFetch = installFetchStub();
  const server = await startServer();
  t.after(async () => {
    await server.close();
    restoreFetch();
  });

  await t.test('/api/search 读取前端字段 wd（POST）', async () => {
    const res = await server.request('/api/search', {
      method: 'POST',
      body: { wd: '测试', sources: [SOURCE], filterAdult: true },
    });
    assert.equal(res.status, 200);
    const data = JSON.parse(res.text);
    assert.equal(data.list.length, 1, 'wd 被正确读取后应搜到 1 条');
    assert.equal(data.list[0].vodId, '101');
    assert.deepEqual(data.failures, []);
  });

  await t.test('/api/search?stream=1 的 NDJSON 事件契约', async () => {
    const res = await server.request(`/api/search?stream=1&${patchedQuery({ wd: '测试', sources: [SOURCE] })}`);
    assert.equal(res.status, 200);
    const events = res.text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const sourceEvent = events.find((e) => e.type === 'source');
    const doneEvent = events.find((e) => e.type === 'done');
    assert.ok(sourceEvent, '应有 type=source 事件');
    assert.equal(sourceEvent.sourceKey, 's1');
    assert.equal(sourceEvent.ok, true);
    assert.equal(sourceEvent.list.length, 1);
    assert.ok(doneEvent, '应有 type=done 事件');
    assert.equal(doneEvent.list.length, 1);
  });

  await t.test('/api/detail 解析 GET 里的 source JSON', async () => {
    const res = await server.request(
      `/api/detail?id=101&source=${encodeURIComponent(JSON.stringify(SOURCE))}`
    );
    assert.equal(res.status, 200, '不应再 400「缺少影片 ID 或数据源地址」');
    const data = JSON.parse(res.text);
    assert.equal(data.videoInfo.title, '测试影片');
    assert.equal(data.episodes.length, 2);
    assert.match(data.episodes[0], /\.m3u8/);
  });

  await t.test('/api/quality?stream=1 先 ping 再逐条结果', async () => {
    const res = await server.request(`/api/quality?stream=1`, {
      method: 'POST',
      body: { items: [{ id: '101', source: SOURCE }] },
    });
    assert.equal(res.status, 200);
    const lines = res.text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(lines[0], { ping: true }, '第一行必须是 ping 心跳');
    const result = lines.find((line) => line.sourceKey === 's1');
    assert.ok(result, '应有探测结果');
    assert.equal(result.height, 1080, '应从 RESOLUTION 取到 1080');
  });

  await t.test('/api/player-state 支持 GET 查询参数（前端真实形态）', async () => {
    const res = await server.request('/api/player-state?paused=1&brightness=0.5&volume=0.8&fullscreen=1');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.text);
    assert.equal(data.state.paused, true);
    assert.equal(data.state.fullscreen, true);
    assert.equal(data.state.brightness, 0.5);
    assert.equal(data.state.volume, 0.8);
  });

  await t.test('/api/status 不返回通配 CORS 头', async () => {
    const res = await server.request('/api/status');
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined, '同源服务不应返回 *');
    assert.equal(JSON.parse(res.text).version, '2.0.0');
  });

  await t.test('传入带正斜杠的 wwwDir 也能正常伺服静态页', async () => {
    // 显式混用正斜杠：wwwDir 不先 path.resolve，候选路径的前缀比较恒为 false，整站会 404
    const slashedDirs = [
      `${HERE}/www`,
      path.join(HERE, 'www').replace(/\\/g, '/'),
    ];
    for (const wwwDir of slashedDirs) {
      const custom = await startServer({ wwwDir });
      try {
        const res = await custom.request('/');
        assert.equal(res.status, 200, `根路径应返回 index.html（wwwDir=${wwwDir}）`);
        assert.match(res.headers['content-type'], /text\/html/);
        assert.ok(res.text.length > 0);
      } finally {
        await custom.close();
      }
    }
  });

  await t.test('/api/local-file 支持 Range 且只允许下载目录内文件', async () => {
    const downloadDir = makeDownloadDir();
    const payload = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const file = path.join(downloadDir, 'demo.mp4');
    fs.writeFileSync(file, payload);

    const local = await startServer({ downloadDir });
    try {
      const url = (p) => `/api/local-file?path=${encodeURIComponent(p)}`;

      const full = await local.request(url(file));
      assert.equal(full.status, 200);
      assert.equal(full.headers['accept-ranges'], 'bytes');
      assert.equal(Number(full.headers['content-length']), payload.length);

      const range = await local.request(url(file), { headers: { Range: 'bytes=0-99' } });
      assert.equal(range.status, 206);
      assert.equal(range.headers['content-range'], `bytes 0-99/${payload.length}`);
      assert.equal(Number(range.headers['content-length']), 100);

      const over = await local.request(url(file), { headers: { Range: 'bytes=99999999-' } });
      assert.equal(over.status, 416);

      // 目录围栏：目录外文件必须 403（用系统临时目录的另一处，跨平台都可解析，
      // 硬编码 C:/Windows/win.ini 在 Linux/macOS 上会被当成相对子路径拼进围栏内，
      // 最终走 realpath 得到 404 而不是 403）
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qtv-outside-'));
      const outsideFile = path.join(outsideDir, 'secret.mp4');
      fs.writeFileSync(outsideFile, 'secret');
      try {
        const outside = await local.request(url(outsideFile));
        assert.equal(outside.status, 403);
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      await local.close();
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  await t.test('/api/proxy 流式透传并转发 Range/206', async () => {
    const proxy = (u) => `/api/proxy?url=${encodeURIComponent(u)}`;
    const target = 'https://93.184.216.34/media.mp4';

    const full = await server.request(proxy(target));
    assert.equal(full.status, 200);
    assert.equal(full.headers['content-type'], 'video/mp4');
    assert.equal(full.headers['content-length'], '4096');
    assert.equal(full.text.length, 4096);

    const part = await server.request(proxy(target), { headers: { Range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], 'bytes 0-99/4096');
    assert.equal(part.headers['accept-ranges'], 'bytes');
    assert.equal(part.text.length, 100);
  });

  await t.test('缓存目录本身是 junction/短名时仍能读到围栏内文件', async () => {
    // CI 的 os.tmpdir() 是 8.3 短名（C:\Users\RUNNER~1\...），realpath 会展开成长名。
    // 若拿 realpath 后的基准去比词法路径的前缀，合法文件会被误判成 403。
    const realDir = makeDownloadDir();
    fs.writeFileSync(path.join(realDir, 'clip.mp4'), 'abc');
    const linkedDir = `${realDir}-link`;
    let linked = false;
    try {
      fs.symlinkSync(realDir, linkedDir, 'junction');
      linked = true;
    } catch {
      // 无权限创建 junction（非 Windows / 受限环境）：跳过，不把环境限制当失败
    }
    if (!linked) {
      fs.rmSync(realDir, { recursive: true, force: true });
      return;
    }

    const viaLink = await startServer({ downloadDir: linkedDir });
    try {
      const res = await viaLink.request(
        `/api/local-file?path=${encodeURIComponent(path.join(linkedDir, 'clip.mp4'))}`
      );
      assert.equal(res.status, 200, 'junction 命中围栏内文件不应 403');
      assert.equal(res.text, 'abc');
    } finally {
      await viaLink.close();
      fs.rmSync(linkedDir, { recursive: true, force: true });
      fs.rmSync(realDir, { recursive: true, force: true });
    }
  });

  await t.test('SSRF：代理私有 / 特殊协议地址必须被拒', async () => {
    for (const target of [
      'http://127.0.0.1:1/x',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
      'http://localhost:8080/',
    ]) {
      const res = await server.request(`/api/proxy?url=${encodeURIComponent(target)}`);
      assert.equal(res.status, 403, `${target} 应被 403 拒绝`);
    }
    const fileRes = await server.request(`/api/proxy?url=${encodeURIComponent('file:///C:/Windows/win.ini')}`);
    assert.equal(fileRes.status, 400, 'file:// 应被 400 拒绝');
  });
});

test('安全边界：Host / SSRF 保留段 / 成人过滤', async (t) => {
  const restoreFetch = installFetchStub();
  const server = await startServer();
  t.after(async () => {
    await server.close();
    restoreFetch();
  });

  await t.test('伪造 Host 必须 400（DNS rebinding）', async () => {
    const res = await server.request('/api/status', { headers: { host: 'evil-rebind.example' } });
    assert.equal(res.status, 400);
  });

  await t.test('CGNAT / 组播 / 保留段必须被 SSRF 闸门拒绝', async () => {
    for (const target of [
      'http://100.64.0.1/',
      'http://100.100.100.100/',
      'http://224.0.0.1/',
      'http://240.0.0.1/',
      'http://[ff02::1]/',
    ]) {
      const res = await server.request(`/api/proxy?url=${encodeURIComponent(target)}`);
      assert.equal(res.status, 403, `${target} 不应被放行`);
    }
  });

  await t.test('liveAllowPrivate 仅放行 /api/live/* 局域网段，且仍拦截 /api/proxy 与回环/元数据', async () => {
    const lanStream = 'http://192.168.1.50/live/index.m3u8';
    const lanProxy = `/api/proxy?url=${encodeURIComponent(lanStream)}`;
    const lanLive = `/api/live/stream?url=${encodeURIComponent(lanStream)}`;

    // 默认关：直播流与测活均拒绝局域网地址
    const beforeLive = await server.request(lanLive);
    assert.equal(beforeLive.status, 403, '默认关闭时 /api/live/stream 应拒绝局域网地址');
    const beforeProbe = await server.request('/api/live/probe', {
      method: 'POST',
      body: { urls: [lanStream] },
    });
    assert.equal(beforeProbe.status, 200);
    assert.equal(JSON.parse(beforeProbe.text).results[0].ok, false, '默认关闭时 /api/live/probe 应拒绝局域网地址');

    // 开启 liveAllowPrivate
    const toggleOn = await server.request('/api/player-state?liveAllowPrivate=1');
    assert.equal(toggleOn.status, 200);
    assert.equal(JSON.parse(toggleOn.text).state.liveAllowPrivate, true);

    try {
      const afterLive = await server.request(lanLive);
      assert.equal(afterLive.status, 200, '开启后 /api/live/stream 应放行局域网 IPTV');
      assert.ok(afterLive.text.includes('/api/live/stream?url='), 'M3U8 子分片应继续走 /api/live/stream');

      const afterProbe = await server.request('/api/live/probe', {
        method: 'POST',
        body: { urls: [lanStream] },
      });
      assert.equal(afterProbe.status, 200);
      assert.equal(JSON.parse(afterProbe.text).results[0].ok, true, '开启后 /api/live/probe 应能探测局域网流');

      // /api/proxy（点播/图片）仍必须严格拒绝局域网
      const stillBlockedProxy = await server.request(lanProxy);
      assert.equal(stillBlockedProxy.status, 403, '开启内网直播后 /api/proxy 仍必须拒绝局域网地址');

      // 回环 / 链路本地云元数据 / 组播在开启后仍必须严格拒绝
      for (const forbidden of [
        'http://127.0.0.1:8080/live.m3u8',
        'http://localhost:8080/live.m3u8',
        'http://169.254.169.254/latest/meta-data/',
        'http://[::1]/live.m3u8',
        'http://[fe80::1]/live.m3u8',
      ]) {
        const res = await server.request(`/api/live/stream?url=${encodeURIComponent(forbidden)}`);
        assert.equal(res.status, 403, `开启内网直播后 ${forbidden} 仍必须被 403 拒绝`);
      }
    } finally {
      await server.request('/api/player-state?liveAllowPrivate=0');
    }

    // 关闭后立即恢复拦截
    const afterOff = await server.request(lanLive);
    assert.equal(afterOff.status, 403, '关闭后 /api/live/stream 应立即恢复拦截');
  });

  await t.test('filterAdult 对条目级成人内容生效', async () => {
    const source = {
      key: 'adult',
      name: '成人源',
      url: 'https://93.184.216.34/api.php/provide/vod?adult=1',
    };
    const filtered = await server.request('/api/search', {
      method: 'POST',
      body: { wd: '测试', sources: [source], filterAdult: true },
    });
    assert.equal(filtered.status, 200);
    assert.equal(JSON.parse(filtered.text).list.length, 0, '开启过滤时应剔除伦理片');

    const raw = await server.request('/api/search', {
      method: 'POST',
      body: { wd: '测试', sources: [source], filterAdult: false },
    });
    assert.equal(raw.status, 200);
    assert.equal(JSON.parse(raw.text).list.length, 1, '关闭过滤时应保留');
  });
});

test('v2.0 算法与边界回归：stripM3u8Ads 保留显式 IV 密钥、放过隐式 IV 加密流且不误删多分组正片', async () => {
  const { stripM3u8Ads } = await import('./local-api-server.mjs');
  // 1. 含显式 IV 的 EXT-X-KEY 广告段被剔除时，密钥声明必须保留
  const m3uWithExplicitIvKey = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:125.0,',
    'main1.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key.bin",IV=0x00000000000000000000000000000001',
    '#EXTINF:5.0,',
    'https://cdn.example.com/video/adjump/ad1.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:130.0,',
    'main2.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const cleaned = stripM3u8Ads(m3uWithExplicitIvKey);
  assert.ok(cleaned.includes('#EXT-X-KEY:METHOD=AES-128'), '显式 IV 的 EXT-X-KEY 必须保留');
  assert.ok(!cleaned.includes('adjump/ad1.ts'), '广告分片必须被剔除');
  assert.ok(cleaned.includes('main1.ts') && cleaned.includes('main2.ts'), '正片分片必须完整保留');

  // 1b. AES-128 无显式 IV（隐式 IV 依赖分片序号）：剔除广告会破坏后续分片解密，必须整份原样放过
  const m3uWithImplicitIvKey = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key.bin"',
    '#EXTINF:125.0,',
    'main1.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:5.0,',
    'https://cdn.example.com/video/adjump/ad1.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:130.0,',
    'main2.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  assert.equal(stripM3u8Ads(m3uWithImplicitIvKey), m3uWithImplicitIvKey, '隐式 IV 的 AES-128 流必须原样返回');

  // 2. 同构多分组封装（如 dytt/rycjapi 每组 5 片）不得误删首组
  const groups = [];
  for (let g = 0; g < 5; g++) {
    groups.push('#EXT-X-DISCONTINUITY');
    for (let s = 0; s < 5; s++) {
      groups.push('#EXTINF:4.0,');
      groups.push(`seg_${g}_${s}.ts`);
    }
  }
  const multiGroup = ['#EXTM3U', '#EXT-X-TARGETDURATION:5', ...groups, '#EXT-X-ENDLIST'].join('\n');
  const kept = stripM3u8Ads(multiGroup);
  assert.ok(kept.includes('seg_0_0.ts'), '同构多分组的首组正片不得被误删');
  assert.ok(kept.includes('seg_4_4.ts'), '尾组正片必须完整保留');
});

test('代理：客户端断开要立刻中止仍在等响应头的上游请求', async (t) => {
  // 回归背景：res.on('close', abort) 曾注册在 await fetchStream 之后。
  // hls.js 拖动进度条会 abort 掉在途分片，而这些请求大多还停在「等响应头」阶段；
  // 不中止的话会一直占着上游连接直到 15s 超时，把本地代理拖满 → 后续分片首字节
  // 超过 10s → 命中 hls.js fragLoadPolicy → 表现为卡整 10 秒。
  //
  // 断言点：请求销毁（客户端断开）后，服务传给 fetch 的 AbortSignal 必须被 abort。
  // 上游用「永不回头」的桩，保证请求稳定停在等响应头阶段。
  const realFetch = globalThis.fetch;
  let capturedSignal = null;
  let abortedByClient = false;

  globalThis.fetch = (input, init) => {
    capturedSignal = init?.signal || null;
    return new Promise((_resolve, reject) => {
      // 永不 resolve：模拟上游迟迟不响应头
      capturedSignal?.addEventListener('abort', () => {
        abortedByClient = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  };

  const server = await startServer();
  t.after(async () => {
    globalThis.fetch = realFetch;
    await server.close();
  });

  const target = 'https://93.184.216.34/hls/seg1.ts';
  const proxy = `/api/proxy?url=${encodeURIComponent(target)}`;

  await new Promise((resolve) => {
    const req = http.get(`${server.base}${proxy}`);
    req.on('error', () => resolve()); // 客户端断开后本地服务结束连接，可能报错
    req.on('response', () => {
      req.destroy();
      resolve();
    });
    // 100ms 后模拟播放器拖动：客户端断开
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 100);
  });

  // 给中止传播留出时间
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.ok(capturedSignal, '服务必须把客户端断开信号传给 fetch');
  assert.ok(
    abortedByClient || capturedSignal.aborted,
    '客户端断开后，等响应头的上游 fetch 必须被 abort（不能拖到 15s 超时）'
  );
});
