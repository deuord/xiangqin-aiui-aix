import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpeakerAnchor, isAnchorPhrase, normalizeAnchorText } from '../lib/speaker-anchor.js';

test('锚定短语忽略空白和标点，识别开始吧/开始对话', () => {
  assert.equal(isAnchorPhrase('开始吧'), true);
  assert.equal(isAnchorPhrase('那我们现在开始吧！'), true);
  assert.equal(isAnchorPhrase('开始 对 话'), true);
  assert.equal(isAnchorPhrase('你好，很高兴认识你'), false);
  assert.equal(isAnchorPhrase(null), false);
  assert.equal(normalizeAnchorText('「开始吧…」'), '开始吧');
});

test('锚定前不接收普通片段，命中短语和 speakerId 后绑定为 me', () => {
  const anchor = createSpeakerAnchor();
  assert.equal(anchor.isAnchored(), false);

  const early = anchor.accept({ text: '你好', speakerId: 3 });
  assert.equal(early.accepted, false);
  assert.equal(early.reason, 'notAnchorPhrase');
  assert.equal(anchor.isAnchored(), false);

  const noId = anchor.accept({ text: '开始吧', speakerId: -1 });
  assert.equal(noId.accepted, false);
  assert.equal(noId.reason, 'noSpeakerId');
  assert.equal(anchor.isAnchored(), false);

  const bound = anchor.accept({ text: '开始吧', speakerId: 3 });
  assert.equal(bound.accepted, true);
  assert.equal(bound.justAnchored, true);
  assert.equal(bound.speaker, 'me');
  assert.equal(anchor.isAnchored(), true);
  assert.equal(anchor.anchorSpeakerId(), 3);

  assert.equal(anchor.speakerFor(3), 'me');
  assert.equal(anchor.speakerFor(4), 'them');
  assert.equal(anchor.speakerFor(-1), 'them');
  assert.equal(anchor.accept({ text: '周末做什么', speakerId: 3 }).speaker, 'me');
  assert.equal(anchor.accept({ text: '周末做什么', speakerId: 4 }).speaker, 'them');
});

test('reset 后需要重新说锚定短语，旧 speakerId 不再算 me', () => {
  const anchor = createSpeakerAnchor();
  anchor.accept({ text: '开始吧', speakerId: 2 });
  assert.equal(anchor.speakerFor(2), 'me');
  anchor.reset();
  assert.equal(anchor.isAnchored(), false);
  assert.equal(anchor.speakerFor(2), 'them');
  assert.equal(anchor.accept({ text: '你好', speakerId: 2 }).accepted, false);
});
