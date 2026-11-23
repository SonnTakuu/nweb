import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWriterFacts,
  createSoraWriter,
  normalizeWriterFacts,
  validateWriterOutput,
} from '../../src/sora/writer.mjs';
import { parseSoraWriterConfig } from '../../src/config.mjs';

const facts = Object.freeze({
  time: { start: '2026-11-20 10:30', end: '2026-11-20 12:00' },
  places: ['东京'],
  people: { count: 2, names: ['爸爸', '妈妈'] },
  weather: '晴，22°C',
  photoCount: 3,
  kind: 'outing',
});

const valid = {
  title: '东京 · 2026年11月20日',
  summary: '2026年11月20日，爸爸和妈妈在东京度过了一段时光。天气是晴，22°C。',
  draft: '这段东京的家庭时光留下了3张照片。',
};

describe('Sora writer facts', () => {
  test('只传时间、地点、displayName、已有天气、张数和类型，不泄露 group 内字段', () => {
    const clean = buildWriterFacts({
      id: 'group-secret',
      startedAt: '2026-11-20T01:30:00Z',
      endedAt: '2026-11-20T03:00:00Z',
      place: '东京',
      places: ['东京', '横滨'],
      peopleCount: 2,
      photoCount: 3,
      kind: 'outing',
      photos: [{ id: 'asset-secret', originalFileName: 'private.jpg' }],
    }, {
      timeZone: 'Asia/Tokyo',
      people: [{ id: 1, username: 'private-login', displayName: '爸爸' }, { id: 2, displayName: '妈妈' }],
      weather: { summary: '晴', temperature: 22, unit: '°C', raw: 'must not pass' },
    });
    assert.deepEqual(clean, {
      time: { start: '2026-11-20 10:30', end: '2026-11-20 12:00' },
      places: ['东京', '横滨'],
      people: { count: 2, names: ['爸爸', '妈妈'] },
      weather: '晴，22°C',
      photoCount: 3,
      kind: 'outing',
    });
    assert.doesNotMatch(JSON.stringify(clean), /group-secret|asset-secret|private-login|private\.jpg/);
  });

  test('拒绝称呼和地点中的邮箱、电话、坐标、路径等私密字符串', () => {
    const clean = buildWriterFacts({
      startedAt: '2026-11-20T01:30:00Z',
      place: '35.6812, 139.7671',
      places: ['https://private.example/photo', '东京'],
      peopleCount: 2,
      kind: 'outing',
    }, { people: [{ displayName: 'a@example.com' }, { displayName: '爸爸' }, { displayName: '+81 90 1234 5678' }] });
    assert.deepEqual(clean.places, ['东京']);
    assert.deepEqual(clean.people.names, ['爸爸']);
  });

  test('预构建 facts 不接受标识符等额外键', () => {
    assert.throws(() => normalizeWriterFacts({ ...facts, assetId: 'secret' }), TypeError);
    assert.throws(() => normalizeWriterFacts({ ...facts, people: { ...facts.people, userId: 1 } }), TypeError);
    assert.equal(normalizeWriterFacts({ ...facts, photoCount: 25_000, people: { count: 1_000, names: [] } }).photoCount, 25_000);
    assert.equal(normalizeWriterFacts({ ...facts, people: { count: 1_000, names: [] } }).people.count, 1_000);
  });
});

describe('Sora writer output validation', () => {
  test('接受严格三键的短三语文案', () => {
    assert.equal(validateWriterOutput(valid, facts, 'zh'), true);
    const factsEn = { ...facts, places: ['Tokyo'], people: { count: 2, names: ['Dad', 'Mom'] } };
    assert.equal(validateWriterOutput({
      title: 'Tokyo · 2026-11-20',
      summary: 'Dad and Mom spent a gentle family outing in Tokyo.',
      draft: 'Three photos keep this memory close.',
    }, factsEn, 'en'), true);
    assert.equal(validateWriterOutput({
      title: '東京 · 2026年11月20日',
      summary: '2026年11月20日、爸爸と妈妈は東京で過ごしました。',
      draft: '3枚の写真が残っています。',
    }, { ...facts, places: ['東京'] }, 'ja'), true);
  });

  test('拒绝多余键、乱回、超长、多句 summary、邮箱手机号和未经事实提供的人名地点', () => {
    assert.equal(validateWriterOutput({ ...valid, extra: 'no' }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, title: '```json' }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, summary: `${valid.summary} 这是第二句。第三句。` }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, draft: '请联系 a@example.com 或 +81 90 1234 5678。' }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, title: '巴黎 · 2026年11月20日' }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, summary: '在海滨公园与爱丽丝喝酒。' }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, summary: '把一起在海滨公园的这段时光，收在这几张照片里。' }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, draft: '2027年也会再来。' }, facts), false);
    assert.equal(validateWriterOutput({ ...valid, draft: '照片内容可能很漂亮。' }, facts), false);
    assert.equal(validateWriterOutput({ title: '平静的一天', summary: '一段普通的回忆。', draft: '愿这份记忆留在心里。' }, facts), false);
  });

  test('没有已有天气时拒绝模型补天气', () => {
    const noWeather = { ...facts, weather: null };
    assert.equal(validateWriterOutput({ ...valid, draft: '天气晴朗。' }, noWeather), false);
  });

  test('自然地使用已给地点时，不把后半句误判成地点', () => {
    const placeFacts = { ...facts, places: ['海滨公园'], people: { count: 2, names: [] } };
    const output = {
      title: '海滨公园 · 2026年11月20日',
      summary: '把一起在海滨公园的这段时光，收在这几张照片里。',
      draft: '这段家庭回忆留在海滨公园。',
    };
    assert.equal(validateWriterOutput(output, placeFacts), true);
  });
});

describe('Sora writer Hermes transport', () => {
  test('只接受完成的助手文字，拒绝工具、截断回复、超大包和外站跳转', async () => {
    const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(valid) }] };
    const complete = { status: 'completed', output: [message] };
    let response = complete;
    const writer = createSoraWriter({
      config: { soraWriter: { enabled: true, url: 'https://hermes.test/p/sora/v1/responses', token: 'writer-token-0123456789' } },
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://hermes.test/p/sora/v1/responses');
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal instanceof AbortSignal);
        assert.equal(options.headers.authorization, 'Bearer writer-token-0123456789');
        const request = JSON.parse(options.body);
        assert.deepEqual(request.tools, []);
        assert.equal(request.tool_choice, 'none');
        assert.match(request.instructions, /换个说法/);
        assert.doesNotMatch(JSON.stringify(request), /以前的私密草稿/);
        return Response.json(response);
      },
    });
    const write = () => writer.write({ facts, rephrase: true, oldDraft: '以前的私密草稿' });
    assert.deepEqual(await write(), valid);
    for (response of [
      { ...complete, status: 'incomplete' },
      { ...complete, output: [{ type: 'function_call' }, message], output_text: JSON.stringify(valid) },
      { ...complete, output: [{ ...message, role: 'user' }] },
      { ...complete, excess: 'x'.repeat(65536) },
    ]) assert.equal(await write(), null);
  });
});

describe('Sora writer config', () => {
  test('默认关闭；启用时要求 URL 和令牌，固定 20 秒且不回显令牌', () => {
    assert.deepEqual(parseSoraWriterConfig({}), { enabled: false, url: null, token: null, timeoutMs: 20_000 });
    const enabled = parseSoraWriterConfig({
      NWEB_SORA_WRITER_URL: 'https://hermes.test/p/sora/v1/responses',
      NWEB_SORA_WRITER_TOKEN: 'writer-token-0123456789',
    });
    assert.deepEqual({ enabled: enabled.enabled, url: enabled.url, timeoutMs: enabled.timeoutMs }, {
      enabled: true, url: 'https://hermes.test/p/sora/v1/responses', timeoutMs: 20_000,
    });
    for (const bad of [
      { NWEB_SORA_WRITER_URL: 'https://hermes.test/v1/responses' },
      { NWEB_SORA_WRITER_TOKEN: 'short' },
      { NWEB_SORA_WRITER_URL: 'ftp://hermes.test/v1/responses', NWEB_SORA_WRITER_TOKEN: 'writer-token-0123456789' },
      { NWEB_SORA_WRITER_URL: 'https://u:secret@hermes.test/v1/responses', NWEB_SORA_WRITER_TOKEN: 'writer-token-0123456789' },
      { NWEB_SORA_WRITER_URL: 'https://hermes.test/v1/responses?profile=sora', NWEB_SORA_WRITER_TOKEN: 'writer-token-0123456789' },
      { NWEB_SORA_WRITER_URL: 'https://hermes.test/p/pm/v1/responses', NWEB_SORA_WRITER_TOKEN: 'writer-token-0123456789' },
    ]) {
      assert.deepEqual(parseSoraWriterConfig(bad), { enabled: false, url: null, token: null, timeoutMs: 20_000 });
    }
  });
});

