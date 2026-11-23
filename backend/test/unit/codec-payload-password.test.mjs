// store 层的纯函数：protojson 编解码、uid、Markdown 派生字段、bcrypt 兼容、文件类型判定。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { encodeProto, decodeProto, newUid, isValidUid, isValidUsername } from '../../src/store/codec.mjs';
import { derive, rebuildPayload } from '../../src/store/payload.mjs';
import { hashPassword, verifyPassword, checkNewPassword } from '../../src/password.mjs';
import { decideType, sanitizeFilename, isValidStoredFilename, sniff } from '../../src/store/filetype.mjs';
import { expandTemplate } from '../../src/store/attachments.mjs';
import { parseRange } from '../../src/routes/files.mjs';
import { PNG, JPG, MP4, PDF } from './helpers.mjs';

describe('protojson', () => {
  // 预期文本按 Go protojson 的规则手写（字段顺序 = .proto 字段号顺序，int64 是字符串，零值省略，消息字段非 null 就输出）。
  test('编码：小驼峰、按字段号顺序、int64 写字符串、零值省略、空消息字段写 {}', () => {
    assert.equal(encodeProto('MemoPayload', { tags: ['家', '家/菜谱'], property: { hasLink: true, hasCode: false } }),
      '{"property":{"hasLink":true},"tags":["家","家/菜谱"]}');
    assert.equal(encodeProto('MemoPayload', { property: {}, tags: [] }), '{"property":{}}');
    assert.equal(encodeProto('MemoPayload', {}), '{}');
    assert.equal(encodeProto('MemoPayload', { location: { placeholder: '例示市', latitude: 34.69, longitude: 135.5 }, property: { hasTaskList: true, hasIncompleteTasks: true } }),
      '{"property":{"hasTaskList":true,"hasIncompleteTasks":true},"location":{"placeholder":"例示市","latitude":34.69,"longitude":135.5}}');
    assert.equal(encodeProto('InstanceStorageSetting', { uploadSizeLimitMb: 30, storageType: 'LOCAL', filepathTemplate: '' }), '{"storageType":"LOCAL","uploadSizeLimitMb":"30"}');
    assert.equal(encodeProto('InstanceStorageSetting', { storageType: 'STORAGE_TYPE_UNSPECIFIED' }), '{}');
    assert.equal(encodeProto('InstanceMemoRelatedSetting', { contentLengthLimit: 8192, disallowPublicVisibility: false }), '{"contentLengthLimit":8192}');
    assert.equal(encodeProto('InstanceBasicSetting', { schemaVersion: '0.26.5', unknownField: 1 }), '{"schemaVersion":"0.26.5"}');
    assert.throws(() => encodeProto('InstanceStorageSetting', { storageType: 'FTP' }));
  });

  test('解码：缺的字段按零值；int64 字符串转数字；下划线名也认；未知字段丢掉；坏 JSON 当空消息；带空白的 Go 输出照样读', () => {
    const s = decodeProto('InstanceStorageSetting', '{"storageType": "S3", "upload_size_limit_mb": "64", "s3Config": {"bucket": "b"}, "extra": 1}');
    assert.equal(s.storageType, 'S3');
    assert.equal(s.uploadSizeLimitMb, 64);
    assert.equal(s.filepathTemplate, '');
    assert.equal(s.s3Config.bucket, 'b');
    assert.equal(s.s3Config.usePathStyle, false);
    assert.equal('extra' in s, false);
    const p = decodeProto('MemoPayload', '{"property":{"hasCode":true},"tags":["a"]}');
    assert.deepEqual(p, { property: { hasLink: false, hasTaskList: false, hasCode: true, hasIncompleteTasks: false }, location: null, tags: ['a'] });
    assert.deepEqual(decodeProto('MemoPayload', 'not json'), { property: null, location: null, tags: [] });
    assert.equal(decodeProto('InstanceStorageSetting', '{"storageType":2}').storageType, 'LOCAL');
  });

  test('往返：编码 → 解码 → 编码 不变', () => {
    for (const [type, v] of [
      ['MemoPayload', { property: { hasLink: true }, tags: ['x'], location: { placeholder: 'p', latitude: -1.5, longitude: 0 } }],
      ['InstanceGeneralSetting', { disallowUserRegistration: true, customProfile: { title: 'T' }, weekStartDayOffset: 1 }],
      ['InstanceMemoRelatedSetting', { reactions: ['👍'], contentLengthLimit: 100, displayWithUpdateTime: true }],
    ]) {
      const text = encodeProto(type, v);
      assert.equal(encodeProto(type, decodeProto(type, text)), text, type);
    }
  });

  test('uid：22 位、shortuuid 字母表、不重复；用户名规则', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newUid()));
    assert.equal(ids.size, 2000);
    for (const id of ids) assert.match(id, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]{22}$/);
    assert.ok(isValidUid('abc-DEF_1') && !isValidUid('../x') && !isValidUid('') && !isValidUid('a'.repeat(65)));
    for (const ok of ['a', 'Ab1', 'a-b', 'x'.repeat(32)]) assert.ok(isValidUsername(ok), ok);
    for (const bad of ['', '-a', 'a-', 'a b', 'x'.repeat(33), 'a_b', '爱']) assert.ok(!isValidUsername(bad), bad);
  });
});

describe('Markdown 派生（payload.tags / property）', () => {
  const tags = (s) => derive(s).tags;
  const prop = (s) => derive(s).property;

  test('Memos 0.26.2 自带用例（plugin/markdown/markdown_test.go TestExtractTags）', () => {
    const cases = [
      ['Just plain text', []], ['Text with #tag', ['tag']], ['Text with #tag1 and #tag2', ['tag1', 'tag2']],
      ['#work is important. #Work #WORK', ['work', 'Work', 'WORK']], ['Tags: #work-notes #2024_plans', ['work-notes', '2024_plans']],
      ['This is important #urgent.', ['urgent']], ['## Heading\n\n# Title\n\nText with #realtag', ['realtag']], ['Issue #123', ['123']],
      ['- Item 1 #todo\n- Item 2 #done', ['todo', 'done']], ['Text with #测试', ['测试']], ['Text #测试。 More text', ['测试']],
      ['#测试test123 content', ['测试test123']], ['#日本語 content', ['日本語']], ['#한국어 content', ['한국어']], ['#work/测试/项目', ['work/测试/项目']],
    ];
    for (const [s, want] of cases) assert.deepEqual(tags(s), want, s);
  });

  test('#tag 边界：标题、单独的 #、## 、空白、转义、词中间、符号与 emoji、最长 100 个码点、去重保序', () => {
    assert.deepEqual(tags('# 标题 #in-heading'), ['in-heading']);
    assert.deepEqual(tags('#'), []);
    assert.deepEqual(tags('# '), []);
    // 第一个 # 后面是 # → 不是标签；goldmark 接着在第二个 # 处再触发一次，所以得到 notatag（照抄 goldmark 的行为）
    assert.deepEqual(tags('##notatag'), ['notatag']);
    assert.deepEqual(tags('#\ttab'), []);
    assert.deepEqual(tags('\\#escaped #real'), ['real']);
    assert.deepEqual(tags('abc#mid'), ['mid']); // goldmark 在任何未转义的 # 处触发
    assert.deepEqual(tags('#a+b #c&d #e,f'), ['a+b', 'c&d', 'e']);
    assert.deepEqual(tags('#🎉party #❤️'), ['🎉party', '❤']); // U+FE0F 是 Mn，不是合法字符
    assert.deepEqual(tags(`#${'a'.repeat(105)}`), ['a'.repeat(100)]);
    assert.deepEqual(tags(`#${'字'.repeat(100)}x`), ['字'.repeat(100)]);
    assert.deepEqual(tags('#b #a #b #A'), ['b', 'a', 'A']);
    assert.deepEqual(tags('line1 #x\nline2#y'), ['x', 'y']);
    assert.deepEqual(tags('&#35;35 &amp;#x'), ['35', 'x']); // goldmark 不在解析阶段处理实体
    // * 是标点(Po) 会截断；~ 是符号(Sm)、_ 是允许的字符，goldmark 会把它们收进标签（照抄）
    assert.deepEqual(tags('**#bold** ~~#del~~ _#em_'), ['bold', 'del~~', 'em_']);
  });

  test('代码、HTML、自动链接、裸 URL 里的 # 不算；链接文字和图片 alt 里的算', () => {
    assert.deepEqual(tags('`#code` #real'), ['real']);
    assert.deepEqual(tags('```\n#fenced\n```\n#after'), ['after']);
    assert.deepEqual(tags('~~~js\n#tilde\n~~~'), []);
    assert.deepEqual(tags('para\n\n    #indented'), []);
    assert.deepEqual(tags('<div>\n#html\n</div>'), []);
    assert.deepEqual(tags('x <span title="#t">#in</span>'), ['in</span>']); // < > 是 Unicode 符号(Sm)，goldmark 也会把它们收进标签
    assert.deepEqual(tags('x <span title="#t">#in </span>'), ['in']);
    assert.deepEqual(tags('<https://a.com/#frag> #ok'), ['ok']);
    assert.deepEqual(tags('see https://x.com/p#frag and www.a.com/#b, #ok'), ['ok']);
    assert.deepEqual(tags('[#inlink](https://x#y)'), ['inlink']);
    assert.deepEqual(tags('![#alt](i.png)'), ['alt']);
    assert.deepEqual(tags('> quote #q'), ['q']);
    assert.deepEqual(tags('| a | #cell |\n|---|---|\n| 1 | #two |'), ['cell', 'two']);
  });

  test('property：链接、代码、任务列表', () => {
    const none = { hasLink: false, hasTaskList: false, hasCode: false, hasIncompleteTasks: false };
    assert.deepEqual(prop('Just plain text'), none);
    assert.deepEqual(prop('Check out [this link](https://example.com)'), { ...none, hasLink: true });
    assert.deepEqual(prop('[ref]\n\n[ref]: https://x'), { ...none, hasLink: true });
    assert.deepEqual(prop('<https://example.com>'), none); // AutoLink 不算
    assert.deepEqual(prop('https://example.com'), none); // 裸 URL 不算
    assert.deepEqual(prop('![img](a.png)'), none); // 图片不算
    assert.deepEqual(prop('Use `console.log()` to debug'), { ...none, hasCode: true });
    assert.deepEqual(prop('```go\nfunc main() {}\n```'), { ...none, hasCode: true });
    assert.deepEqual(prop('- [x] Completed task'), { ...none, hasTaskList: true });
    assert.deepEqual(prop('- [ ] Todo item'), { ...none, hasTaskList: true, hasIncompleteTasks: true });
    assert.deepEqual(prop('- [x] Done\n- [ ] Not done'), { ...none, hasTaskList: true, hasIncompleteTasks: true });
    assert.deepEqual(prop('1. [X] ordered'), { ...none, hasTaskList: true });
    assert.deepEqual(prop('* [ ]'), { ...none, hasTaskList: true, hasIncompleteTasks: true });
    assert.deepEqual(prop('[ ] not in a list'), none);
    assert.deepEqual(prop('- text [ ] later'), none);
    assert.deepEqual(prop('# Title\n\n[Link](url)\n\n`code`\n\n- [ ] Task'), { hasLink: true, hasTaskList: true, hasCode: true, hasIncompleteTasks: true });
  });

  test('重算 payload 保留 location 等其他字段', () => {
    const old = { location: { placeholder: '例示市', latitude: 1, longitude: 2 }, tags: ['old'], property: { hasLink: true } };
    const next = rebuildPayload(old, '#new');
    assert.deepEqual(next.location, old.location);
    assert.deepEqual(next.tags, ['new']);
    assert.equal(next.property.hasLink, false);
    assert.equal(encodeProto('MemoPayload', rebuildPayload({}, 'plain')), '{"property":{}}');
  });
});

describe('bcrypt 兼容', () => {
  // 下面这条是用 NWeb 自己（bcryptjs，cost 10，$2a$ 前缀）对测试明文预先算好的，不是任何真实密码。
  const KNOWN_PLAIN = 'nweb-compat-test-密码';
  const KNOWN_HASH = '$2a$10$tk16FsG8a.Y1RESeC2m5mOcPXHWA54uXSi9n09l/Iypy8Uj5CQrPm';

  test('内置的 $2a$10$ 哈希能校验；格式 60 字符；错误密码不过', async () => {
    assert.match(KNOWN_HASH, /^\$2a\$10\$[./A-Za-z0-9]{53}$/);
    assert.equal(await verifyPassword(KNOWN_PLAIN, KNOWN_HASH), true);
    assert.equal(await verifyPassword('nweb-compat-test-密', KNOWN_HASH), false);
  });

  test('公开的 bcrypt 测试向量（openwall crypt_blowfish：U*U，$2a$05$）', async () => {
    assert.equal(await verifyPassword('U*U', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'), true);
    // 同一个哈希把前缀换成 $2b$ / $2y$ 也照样能校验（Go 的 x/crypto 生成 $2a$，别的实现可能生成 $2b$/$2y$）
    assert.equal(await verifyPassword('U*U', '$2b$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'), true);
    assert.equal(await verifyPassword('U*U', '$2y$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'), true);
  });

  test('现算：生成 $2a$10$，能校验；非法哈希不抛错只返回 false；新密码规则 8 位到 72 字节', async () => {
    const h = await hashPassword('fresh-password');
    assert.match(h, /^\$2a\$10\$[./A-Za-z0-9]{53}$/);
    assert.equal(await verifyPassword('fresh-password', h), true);
    for (const bad of ['', 'plain', '$2a$10$short', null]) assert.equal(await verifyPassword('x', bad), false);
    assert.equal(checkNewPassword('1234567'), 'password_too_short');
    assert.equal(checkNewPassword('12345678'), null);
    assert.equal(checkNewPassword('密'.repeat(24)), null); // 72 字节
    assert.equal(checkNewPassword('密'.repeat(25)), 'password_too_long');
    assert.equal(checkNewPassword(12345678), 'bad_password');
  });
});

describe('附件：类型、文件名、路径模板、Range', () => {
  test('嗅探以内容为准；声称和内容的大类不符拒绝；白名单外（HTML、SVG、脚本、未知二进制）拒绝', () => {
    assert.equal(decideType({ claimed: 'image/png', filename: 'a.png', bytes: PNG }), 'image/png');
    assert.equal(decideType({ claimed: 'image/png', filename: 'a.png', bytes: JPG }), 'image/jpeg'); // 都是图片，以内容为准
    assert.equal(decideType({ claimed: '', filename: 'x', bytes: MP4 }), 'video/mp4');
    assert.equal(decideType({ claimed: 'image/jpeg', filename: 'v.jpg', bytes: MP4 }), null); // 声称图片、实际视频
    assert.equal(decideType({ claimed: 'application/pdf', filename: 'a.pdf', bytes: PDF }), 'application/pdf');
    assert.equal(decideType({ claimed: 'text/plain', filename: 'a.txt', bytes: new TextEncoder().encode('你好') }), 'text/plain');
    assert.equal(decideType({ claimed: 'text/html', filename: 'a.html', bytes: new TextEncoder().encode('<script>alert(1)</script>') }), null);
    assert.equal(decideType({ claimed: 'image/svg+xml', filename: 'a.svg', bytes: new TextEncoder().encode('<svg onload=alert(1)>') }), null);
    assert.equal(decideType({ claimed: 'application/octet-stream', filename: 'a.exe', bytes: new Uint8Array([0x4d, 0x5a, 0, 0]) }), null);
    assert.equal(decideType({ claimed: 'text/plain', filename: 'a.txt', bytes: new Uint8Array([0x61, 0, 0x62]) }), null); // 带 NUL
    assert.equal(decideType({ claimed: '', filename: 'r.docx', bytes: new Uint8Array([0x50, 0x4b, 3, 4, 0]) }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(sniff(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'image/webp');
    assert.equal(sniff(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])), 'image/heic');
  });

  test('文件名净化：去路径、去控制字符、首尾空格和点、过长截断保留扩展名；结果都能通过 Memos 的 validateFilename', () => {
    const cases = [['../../etc/passwd', 'passwd'], ['..\\..\\a.jpg', 'a.jpg'], ['.hidden.png', 'hidden.png'], [' a.png. ', 'a.png'],
      ['a\u0000b\nc.png', 'abc.png'], ['', 'file.png'], ['..', 'file.png'], ['a<b>.png', 'a_b_.png']];
    for (const [input, want] of cases) assert.equal(sanitizeFilename(input, 'image/png'), want, JSON.stringify(input));
    const long = sanitizeFilename(`${'长'.repeat(200)}.jpg`, 'image/jpeg');
    assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith('.jpg'));
    for (const n of ['../x', 'a/b', 'a\\b', '.a', 'a.', ' a', 'a ']) assert.equal(isValidStoredFilename(n), false, n);
    for (const [input] of cases) assert.ok(isValidStoredFilename(sanitizeFilename(input, 'image/png')));
  });

  test('路径模板占位符；不含 {filename} 时补在末尾', () => {
    const d = new Date(2026, 0, 2, 3, 4, 5);
    assert.equal(expandTemplate('assets/{timestamp}_{filename}', 'a.jpg', 'U', d), `assets/${Math.floor(d.getTime() / 1000)}_a.jpg`);
    assert.equal(expandTemplate('{year}/{month}/{day}/{hour}{minute}{second}', 'a.jpg', 'U', d), '2026/01/02/030405/a.jpg');
    assert.match(expandTemplate('x/{uuid}_{filename}', 'a', 'U', d), /^x\/[0-9a-f-]{36}_a$/);
  });

  test('Range 解析', () => {
    assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
    assert.equal(parseRange('bytes=100-', 100), 'invalid');
    assert.equal(parseRange('bytes=5-1', 100), 'invalid');
    assert.equal(parseRange('bytes=0-1,5-6', 100), null);
    assert.equal(parseRange(undefined, 100), null);
  });
});
