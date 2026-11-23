// 官方 Memos 0.26.2 -> NWEB 的隔离端到端测试。
//
// 默认不拉镜像、不启动容器：
//   NWEB_IMPORT_DOCKER_E2E=1 node --test --test-concurrency=1 \
//     test/integration/memos-import.test.mjs
//
// 开启后，空的官方容器负责创建合成用户、动态、附件、评论、反应、置顶、归档和引用；
// 停容器后只在临时源库上制造「声明大小不符」及新增量，最后通过 NWEB HTTP 读回。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '../..');
const IMAGE = 'neosmemo/memos:0.26.2';
const IMPORTER = join(BACKEND, 'scripts/import-memos.mjs');
const ENABLED = process.env.NWEB_IMPORT_DOCKER_E2E === '1';

const PASSWORDS = Object.freeze(Object.fromEntries(
  ['admin', 'alice', 'bob'].map((name) => [name, `import-${name}-${randomBytes(12).toString('hex')}`]),
));
const PNG = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#548b62' } }).png().toBuffer();

function docker(args) {
  return spawnSync('docker', args, {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    maxBuffer: 8 * 1024 * 1024,
  });
}

function assertPrerequisites() {
  assert.ok(existsSync(IMPORTER), `导入工具不存在：${IMPORTER}`);
  const image = docker(['image', 'inspect', IMAGE]);
  assert.equal(image.status, 0, `本机没有官方镜像 ${IMAGE}；请先准备该镜像再运行此 E2E`);
}

function tempRoot() {
  return join(tmpdir(), `nweb-memos-import-e2e-${process.pid}-${randomBytes(4).toString('hex')}`);
}

function fingerprint(root) {
  const entries = [];
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, relative);
      else if (!/-wal$|-shm$|-journal$/.test(entry.name)) {
        entries.push(`${relative}\t${statSync(path).size}\t${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return entries.join('\n');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitFor(check, { attempts = 200, delayMs = 250 } = {}) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw lastError ?? new Error('等待隔离服务超时');
}

async function startOfficialMemos(sourceDir) {
  const port = await freePort();
  const name = `nweb-memos-import-${process.pid}-${randomBytes(4).toString('hex')}`;
  const started = docker([
    'run', '-d', '--rm', '--name', name,
    '--publish', `127.0.0.1:${port}:5230`,
    '--mount', `type=bind,source=${sourceDir},target=/var/opt/memos`,
    IMAGE,
  ]);
  assert.equal(started.status, 0, `官方临时容器未启动：${started.stderr}`);
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => {
      const state = docker(['inspect', '--format', '{{.State.Status}}', name]);
      if (state.status !== 0 || ['exited', 'dead'].includes(state.stdout.trim())) {
        throw new Error(`官方临时容器已退出：${state.stdout.trim()} ${state.stderr.trim()}`);
      }
      const response = await fetch(`${base}/api/v1/instance/profile`);
      return response.status === 200;
    });
    return { base, name };
  } catch (error) {
    docker(['rm', '-f', name]);
    throw error;
  }
}

async function stopOfficialMemos(service) {
  if (!service) return;
  const stopped = docker(['stop', '--time', '10', service.name]);
  if (stopped.status !== 0) {
    const removed = docker(['rm', '-f', service.name]);
    assert.equal(removed.status, 0, `官方临时容器清理失败：${removed.stderr}`);
  }
}

async function jsonRequest(base, token, method, path, json) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  let body = null;
  try { body = JSON.parse(bytes.toString('utf8')); } catch {}
  return { status: response.status, body, bytes, headers: response.headers };
}

function assertWrite(response, label) {
  assert.ok([200, 201].includes(response.status), `${label} 失败：HTTP ${response.status} ${JSON.stringify(response.body)}`);
  assert.ok(response.body && typeof response.body === 'object', `${label} 没有 JSON 响应`);
  return response.body;
}

async function signIn(base, account) {
  const response = await jsonRequest(base, null, 'POST', '/api/v1/auth/signin', {
    passwordCredentials: { username: account, password: PASSWORDS[account] },
  });
  assert.equal(response.status, 200, `官方 Memos ${account} 登录失败：${JSON.stringify(response.body)}`);
  assert.ok(response.body?.accessToken, `官方 Memos ${account} 没有返回 accessToken`);
  return response.body.accessToken;
}

async function createUser(base, token, { username, displayName, role = 'USER' }) {
  const response = await jsonRequest(base, token, 'POST', '/api/v1/users', {
    username,
    displayName,
    password: PASSWORDS[username],
    role,
  });
  const body = assertWrite(response, `官方创建用户 ${username}`);
  assert.equal(body.username, username);
  assert.ok(body.name, `官方创建用户 ${username} 没有 name`);
  return body;
}

async function createMemo(base, token, content, visibility) {
  const response = await jsonRequest(base, token, 'POST', '/api/v1/memos', { content, visibility, state: 'NORMAL' });
  const body = assertWrite(response, `官方创建 ${visibility} 动态`);
  assert.match(body.name ?? '', /^memos\//);
  return body;
}

async function updateMemo(base, token, memo, fields, updateMask) {
  const response = await jsonRequest(base, token, 'PATCH', `/api/v1/${memo.name}?updateMask=${encodeURIComponent(updateMask)}`, {
    name: memo.name,
    ...fields,
  });
  const body = assertWrite(response, `官方修改 ${memo.name}`);
  assert.equal(body.name, memo.name);
  return body;
}

async function createOfficialSource(sourceDir) {
  const service = await startOfficialMemos(sourceDir);
  try {
    const admin = await createUser(service.base, null, { username: 'admin', displayName: 'Import Admin', role: 'ADMIN' });
    assert.equal(admin.role, 'ADMIN', '官方首个账号没有创建为 ADMIN');
    const adminToken = await signIn(service.base, 'admin');
    const storage = await jsonRequest(service.base, adminToken, 'PATCH', '/api/v1/instance/settings/STORAGE', {
      storageSetting: { storageType: 'LOCAL', filepathTemplate: 'assets/{uuid}/{filename}', uploadSizeLimitMb: 30 },
    });
    assert.equal(assertWrite(storage, '设置官方本地附件存储').storageSetting.storageType, 'LOCAL');
    const alice = await createUser(service.base, adminToken, { username: 'alice', displayName: 'Import Alice' });
    const bob = await createUser(service.base, adminToken, { username: 'bob', displayName: 'Import Bob' });
    const aliceToken = await signIn(service.base, 'alice');
    const bobToken = await signIn(service.base, 'bob');

    const publicMemo = await createMemo(service.base, aliceToken, '公开动态 #旅行/大阪 #todo', 'PUBLIC');
    const workspaceMemo = await createMemo(service.base, aliceToken, '登录可见动态 #家', 'PROTECTED');
    const privateMemo = await createMemo(service.base, aliceToken, '私密动态 secret-note', 'PRIVATE');
    const archivedMemo = await createMemo(service.base, aliceToken, '归档公开动态 #archived', 'PUBLIC');
    await updateMemo(service.base, aliceToken, publicMemo, { pinned: true }, 'pinned');
    await updateMemo(service.base, aliceToken, archivedMemo, { state: 'ARCHIVED' }, 'state');

    const attachmentResponse = await jsonRequest(service.base, aliceToken, 'POST', '/api/v1/attachments', {
      filename: 'pixel.png',
      type: 'image/png',
      content: PNG.toString('base64'),
    });
    const attachment = assertWrite(attachmentResponse, '官方创建 PNG 附件');
    assert.match(attachment.name ?? '', /^attachments\//);
    const bindResponse = await jsonRequest(service.base, aliceToken, 'PATCH', `/api/v1/${publicMemo.name}/attachments`, {
      attachments: [{ name: attachment.name }],
    });
    assertWrite(bindResponse, '官方绑定 PNG 附件');

    const commentOne = await jsonRequest(service.base, bobToken, 'POST', `/api/v1/${publicMemo.name}/comments`, {
      content: '评论一来自 bob', visibility: 'PUBLIC', state: 'NORMAL',
    });
    const commentTwo = await jsonRequest(service.base, aliceToken, 'POST', `/api/v1/${publicMemo.name}/comments`, {
      content: '评论二来自 alice', visibility: 'PUBLIC', state: 'NORMAL',
    });
    assertWrite(commentOne, '官方创建 bob 评论');
    assertWrite(commentTwo, '官方创建 alice 评论');

    for (const [token, reactionType] of [[aliceToken, '👍'], [bobToken, '🎉']]) {
      const reaction = await jsonRequest(service.base, token, 'POST', `/api/v1/${publicMemo.name}/reactions`, {
        reaction: { contentId: publicMemo.name, reactionType },
      });
      assertWrite(reaction, `官方创建 ${reactionType} 反应`);
    }

    const relation = await jsonRequest(service.base, aliceToken, 'PATCH', `/api/v1/${publicMemo.name}/relations`, {
      relations: [{
        memo: { name: publicMemo.name },
        relatedMemo: { name: workspaceMemo.name },
        type: 'REFERENCE',
      }],
    });
    assertWrite(relation, '官方创建引用关系');

    const listed = await jsonRequest(service.base, aliceToken, 'GET', '/api/v1/memos?pageSize=50');
    assert.equal(listed.status, 200, `官方列动态失败：${JSON.stringify(listed.body)}`);
    assert.ok(listed.body?.memos?.some((memo) => memo.name === publicMemo.name), '官方接口读不到刚创建的动态');

    return {
      users: { admin, alice, bob },
      memos: { publicMemo, workspaceMemo, privateMemo, archivedMemo },
      attachment,
    };
  } finally {
    await stopOfficialMemos(service);
  }
}

function uid(name) {
  return name.replace(/^memos\//, '');
}

function readAttachmentRow(sourceDir, attachmentName) {
  const dbPath = join(sourceDir, 'memos_prod.db');
  assert.ok(existsSync(dbPath), `官方容器没有生成源库：${dbPath}`);
  const db = new DatabaseSync(dbPath);
  const row = db.prepare('SELECT uid, size, blob, reference FROM attachment WHERE filename = ?').get(attachmentName);
  assert.ok(row, `源库没有官方创建的附件：${attachmentName}`);
  assert.ok(Number(row.size) > 0, '官方 PNG 附件大小应为正数');
  db.close();
  return row;
}

function setAttachmentSize(sourceDir, uidValue, size) {
  const db = new DatabaseSync(join(sourceDir, 'memos_prod.db'));
  db.prepare('UPDATE attachment SET size = ? WHERE uid = ?').run(size, uidValue);
  db.close();
}

function addSourceIncrement(sourceDir, id, uidValue, content) {
  const db = new DatabaseSync(join(sourceDir, 'memos_prod.db'));
  const alice = db.prepare("SELECT id FROM user WHERE username = 'alice'").get();
  assert.ok(alice, '源库里没有 alice');
  db.prepare(`INSERT INTO memo
    (id, uid, creator_id, created_ts, updated_ts, row_status, content, visibility, pinned, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, uidValue, alice.id, 1711000000 + id, 1711000000 + id, 'NORMAL', content, 'PUBLIC', 0, JSON.stringify({ tags: ['incremental'] }));
  db.close();
}

function runImporter(sourceDir, targetDir, key, { apply }) {
  const result = spawnSync(process.execPath, [IMPORTER, '--source', sourceDir, '--target', targetDir, ...(apply ? ['--apply'] : [])], {
    cwd: BACKEND,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, NWEB_SECRET_KEY: key },
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `导入失败（apply=${apply}）：\n${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  function assertNumeric(value) {
    if (typeof value === 'object' && value !== null) Object.values(value).forEach(assertNumeric);
    else assert.equal(typeof value, 'number');
  }
  assertNumeric(report);
  assert.equal(report.ok, 1);
  return report;
}

async function startNweb(targetDir, key) {
  const dbPath = join(targetDir, 'nweb.db');
  const dataDir = join(targetDir, 'files');
  assert.ok(existsSync(dbPath), `目标库不存在：${dbPath}`);
  assert.ok(existsSync(dataDir), `目标附件目录不存在：${dataDir}`);
  const port = await freePort();
  const webDir = join(targetDir, 'web');
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>NWEB import test</title>');
  const child = spawn(process.execPath, ['--no-warnings', 'src/server.mjs'], {
    cwd: BACKEND,
    env: {
      PATH: process.env.PATH,
      NWEB_PORT: String(port),
      NWEB_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
      NWEB_DB_PATH: dbPath,
      NWEB_DATA_DIR: dataDir,
      NWEB_SECRET_KEY: key,
      NWEB_WEB_DIR: webDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (value) => logs.push(String(value)));
  child.stderr.on('data', (value) => logs.push(String(value)));
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`NWEB 启动失败：${logs.join('')}`);
      return (await fetch(`${base}/api/health`)).ok;
    });
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
  return {
    base,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
    }),
  };
}

function nwebClient(base) {
  let cookie = '';
  return {
    async req(method, path, { json, form } = {}) {
      const headers = {};
      let body;
      if (cookie) headers.cookie = cookie;
      if (json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(json);
      } else if (form) body = form;
      const response = await fetch(`${base}${path}`, { method, headers, body });
      for (const value of response.headers.getSetCookie?.() ?? []) {
        const pair = value.split(';', 1)[0];
        if (pair.startsWith('nweb_sid=')) cookie = pair;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      let bodyJson = null;
      try { bodyJson = JSON.parse(bytes.toString('utf8')); } catch {}
      return { status: response.status, body: bodyJson, bytes, headers: response.headers };
    },
  };
}

async function nwebLogin(base, username, password) {
  const browser = nwebClient(base);
  const response = await browser.req('POST', '/api/auth/signin', { json: { username, password } });
  assert.equal(response.status, 200, `NWEB ${username} 登录失败：${JSON.stringify(response.body)}`);
  return browser;
}

async function createTargetPost(browser, marker) {
  const form = new FormData();
  form.set('content', marker);
  form.set('visibility', 'public');
  const response = await browser.req('POST', '/api/posts', { form });
  assert.equal(response.status, 201, `目标新动态创建失败：${JSON.stringify(response.body)}`);
  return response.body.post;
}

test('官方 Memos 0.26.2 源导入 NWEB：API 数据、字节、重跑与新增量', { skip: ENABLED ? false : '显式设置 NWEB_IMPORT_DOCKER_E2E=1 才运行隔离容器测试' }, async () => {
  assertPrerequisites();
  const root = tempRoot();
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const dryTargetDir = join(root, 'dry-target');
  const key = randomBytes(32).toString('hex');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(dryTargetDir, { recursive: true });
  let nweb;
  try {
    const origin = join(root, 'memos');
    mkdirSync(origin);
    const source = await createOfficialSource(origin);
    cpSync(origin, sourceDir, { recursive: true });
    const sizeRow = readAttachmentRow(sourceDir, 'pixel.png');
    assert.ok(sizeRow.reference && !sizeRow.blob, '官方镜像必须把测试图片保存为本地文件');
    setAttachmentSize(sourceDir, sizeRow.uid, PNG.length + 17);
    const sourceBeforeImport = fingerprint(sourceDir);
    const sourceDb = new DatabaseSync(join(sourceDir, 'memos_prod.db'));
    const passwordHash = sourceDb.prepare('SELECT password_hash FROM user WHERE username = ?').get('alice').password_hash;
    sourceDb.close();
    assert.match(passwordHash, /^\$2a\$10\$/, '官方接口创建的密码不是 Go bcrypt 10');

    const dryOutput = runImporter(sourceDir, dryTargetDir, key, { apply: false });
    assert.deepEqual(dryOutput.source, { user: 3, memo: 6, memo_relation: 3, reaction: 2, attachment: 1 });
    assert.equal(dryOutput.sizeMismatches, 1);
    assert.equal(dryOutput.posts, 4);
    assert.equal(dryOutput.comments, 2);
    assert.equal(readdirSync(dryTargetDir).length, 0, '不带 --apply 不应写目标目录');
    assert.equal(fingerprint(sourceDir), sourceBeforeImport, '演练模式改动了源目录');

    const initial = runImporter(sourceDir, targetDir, key, { apply: true });
    assert.deepEqual(initial.insert, initial.verified);
    assert.equal(initial.verifiedBytes, PNG.length);
    const imported = new DatabaseSync(join(targetDir, 'nweb.db'), { readOnly: true });
    const importedHash = imported.prepare("SELECT password_hash FROM user WHERE username='alice'").get().password_hash;
    imported.close();
    assert.ok(importedHash === passwordHash, '必须逐字节保留原哈希');
    assert.equal(fingerprint(sourceDir), sourceBeforeImport, '实跑改动了离线副本');
    nweb = await startNweb(targetDir, key);
    const alice = await nwebLogin(nweb.base, 'alice', PASSWORDS.alice);
    const ids = {
      public: uid(source.memos.publicMemo.name),
      workspace: uid(source.memos.workspaceMemo.name),
      private: uid(source.memos.privateMemo.name),
      archived: uid(source.memos.archivedMemo.name),
    };

    const page = await alice.req('GET', '/api/posts');
    assert.equal(page.status, 200);
    assert.ok(page.body.items.some((item) => item.id === ids.public));
    assert.ok(page.body.items.some((item) => item.id === ids.workspace));
    assert.ok(page.body.items.some((item) => item.id === ids.private));
    assert.ok(!page.body.items.some((item) => item.id === ids.archived));

    const post = await alice.req('GET', `/api/posts/${ids.public}`);
    assert.equal(post.status, 200);
    assert.equal(post.body.post.pinned, true);
    assert.equal(post.body.post.visibility, 'public');
    const metadata = new DatabaseSync(join(sourceDir, 'memos_prod.db'), { readOnly: true });
    const times = metadata.prepare('SELECT created_ts,updated_ts FROM memo WHERE uid=?').get(ids.public);
    metadata.close();
    assert.equal(Date.parse(post.body.post.createdAt), times.created_ts * 1000);
    assert.equal(Date.parse(post.body.post.updatedAt), times.updated_ts * 1000);
    assert.deepEqual([...post.body.post.tags].sort(), ['todo', '旅行/大阪']);
    assert.equal(post.body.post.comments.count, 2);
    assert.deepEqual(Object.fromEntries(post.body.post.reactions.map((item) => [item.type, item.count])), { '👍': 1, '🎉': 1 });

    const bob = await nwebLogin(nweb.base, 'bob', PASSWORDS.bob);
    assert.equal((await bob.req('GET', `/api/posts/${ids.private}`)).status, 404);
    assert.equal((await bob.req('GET', `/api/posts/${ids.workspace}`)).status, 200);
    const archived = await alice.req('GET', '/api/posts?tab=archived');
    assert.equal(archived.status, 200);
    assert.ok(archived.body.items.some((item) => item.id === ids.archived));
    const comments = await alice.req('GET', `/api/posts/${ids.public}/comments`);
    assert.equal(comments.status, 200);
    assert.deepEqual(comments.body.items.map((item) => item.content).sort(), ['评论一来自 bob', '评论二来自 alice'].sort());
    const relations = await alice.req('GET', `/api/posts/${ids.public}/relations`);
    assert.equal(relations.status, 200);
    assert.deepEqual(relations.body.references.map((item) => item.id), [ids.workspace]);

    const attachmentPost = post.body.post.attachments.find((item) => item.filename === 'pixel.png');
    assert.ok(attachmentPost, 'NWEB 读回时缺少官方创建的 PNG 附件');
    assert.equal(attachmentPost.size, PNG.length, '导入后没有按实际 PNG 字节修正错误声明大小');
    const png = await alice.req('GET', attachmentPost.url);
    assert.equal(png.status, 200);
    assert.deepEqual(png.bytes, PNG, 'PNG 字节在导入后被改写');
    assert.equal(attachmentPost.size, Number(sizeRow.size), '导入后的 PNG 大小与官方源不一致');

    const targetOnly = await createTargetPost(alice, `target-only-${Date.now()}`);
    const edited = await alice.req('PATCH', `/api/posts/${ids.public}`, { json: { content: '目标侧修改，应保留' } });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    await nweb.stop();
    nweb = null;

    const sourceAfterFirstImport = fingerprint(sourceDir);
    const rerun = runImporter(sourceDir, targetDir, key, { apply: true });
    assert.ok(Object.values(rerun.insert).every(n => n === 0));
    assert.equal(rerun.copiedFiles, 0);
    assert.equal(rerun.targetEdited.memo, 1);
    assert.equal(fingerprint(sourceDir), sourceAfterFirstImport, '重复导入改动了源目录');
    nweb = await startNweb(targetDir, key);
    const aliceAgain = await nwebLogin(nweb.base, 'alice', PASSWORDS.alice);
    const repeat = await aliceAgain.req('GET', '/api/posts');
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.items.filter((item) => item.id === targetOnly.id).length, 1, '重复导入复制了目标新动态');
    assert.equal((await aliceAgain.req('GET', `/api/posts/${ids.public}`)).body.post.content, '目标侧修改，应保留');
    await nweb.stop();
    nweb = null;

    addSourceIncrement(sourceDir, 100, 'incremental-source-000000000000001', '源端新增量 #incremental');
    const sourceBeforeIncrement = fingerprint(sourceDir);
    const increment = runImporter(sourceDir, targetDir, key, { apply: true });
    assert.deepEqual(increment.insert, { user: 0, memo: 1, memo_relation: 0, reaction: 0, attachment: 0 });
    assert.equal(increment.copiedBytes, 0);
    assert.equal(fingerprint(sourceDir), sourceBeforeIncrement, '新增量导入改动了源目录');
    nweb = await startNweb(targetDir, key);
    const adminAgain = await nwebLogin(nweb.base, 'admin', PASSWORDS.admin);
    const finalPage = await adminAgain.req('GET', '/api/posts');
    assert.equal(finalPage.status, 200);
    assert.ok(finalPage.body.items.some((item) => item.id === 'incremental-source-000000000000001'));
    assert.ok(finalPage.body.items.some((item) => item.id === targetOnly.id), '新增量导入删除了目标新动态');
  } finally {
    await nweb?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});


