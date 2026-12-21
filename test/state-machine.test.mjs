import test from 'node:test';
import assert from 'node:assert/strict';
import { createStateMachine, STATE, STRATEGY, isClosingIntent, DEFAULT_SILENCE_MS } from '../lib/state-machine.js';

test('初始为 IDLE，策略是主导', () => {
  const sm = createStateMachine();
  assert.equal(sm.state, STATE.IDLE);
  assert.equal(sm.snapshot().strategy, STRATEGY.LEAD);
  assert.equal(sm.snapshot().strategyLabel, '主导');
});

test('前两轮是 OPENING，第三轮进入 FLOWING 并切到辅助', () => {
  const sm = createStateMachine();
  assert.equal(sm.onTurn('你好，很高兴认识你', 1000).state, STATE.OPENING);
  assert.equal(sm.snapshot().strategy, STRATEGY.LEAD);
  assert.equal(sm.onTurn('我平时喜欢跑步', 2000).state, STATE.OPENING);
  const third = sm.onTurn('周末一般去公园', 3000);
  assert.equal(third.state, STATE.FLOWING);
  assert.equal(third.changed, true);
  assert.equal(sm.snapshot().strategy, STRATEGY.ASSIST);
  assert.equal(sm.snapshot().strategyLabel, '辅助');
});

test('聊天中满 8 秒静音进入 SILENCE，重新开口回到 FLOWING', () => {
  const sm = createStateMachine();
  sm.onTurn('一', 1000);
  sm.onTurn('二', 2000);
  sm.onTurn('三', 3000);
  assert.equal(sm.tick(3000 + DEFAULT_SILENCE_MS - 1).changed, false);
  const silence = sm.tick(3000 + DEFAULT_SILENCE_MS);
  assert.equal(silence.changed, true);
  assert.equal(silence.state, STATE.SILENCE);
  assert.equal(sm.snapshot().strategy, STRATEGY.ASSIST);
  const back = sm.onTurn('刚才说到哪了', 3000 + DEFAULT_SILENCE_MS + 1000);
  assert.equal(back.state, STATE.FLOWING);
});

test('开场中（轮次还少）也会进入 SILENCE', () => {
  const sm = createStateMachine();
  sm.onTurn('你好', 1000);
  assert.equal(sm.tick(1000 + 8000).state, STATE.SILENCE);
  // 从 SILENCE 回来时轮次还不到 3，就回到 OPENING，继续主导。
  const back = sm.onTurn('嗯', 10000);
  assert.equal(back.state, STATE.OPENING);
  assert.equal(back.strategy, STRATEGY.LEAD);
});

test('告别意图触发 CLOSING 且不再回退', () => {
  const sm = createStateMachine();
  sm.onTurn('一', 1000);
  sm.onTurn('二', 2000);
  sm.onTurn('三', 3000);
  const closing = sm.onTurn('今天很高兴认识你，下次再聊', 4000);
  assert.equal(closing.state, STATE.CLOSING);
  assert.equal(closing.strategy, STRATEGY.CLOSE);
  assert.equal(closing.strategyLabel, '收尾');
  assert.equal(sm.onTurn('好的', 5000).state, STATE.CLOSING);
  assert.equal(sm.tick(100000).state, STATE.CLOSING);
});

test('isClosingIntent 覆盖常见收尾语，但不误伤普通聊天', () => {
  assert.equal(isClosingIntent('我先回去啦，下次再约'), true);
  assert.equal(isClosingIntent('加个微信吧'), true);
  assert.equal(isClosingIntent('今天天气挺热的'), false);
  assert.equal(isClosingIntent(''), false);
  assert.equal(isClosingIntent(null), false);
});

test('resume 把静音计时重置到恢复时刻', () => {
  const sm = createStateMachine();
  sm.onTurn('一', 1000);
  sm.onTurn('二', 2000);
  sm.onTurn('三', 3000);
  sm.resume(9000);
  assert.equal(sm.lastTurnAt, 9000);
  assert.equal(sm.tick(12000).changed, false);
  assert.equal(sm.tick(17000).state, STATE.SILENCE);
});

test('reset 回到初始状态', () => {
  const sm = createStateMachine();
  sm.onTurn('一', 1000);
  sm.onTurn('二', 2000);
  sm.onTurn('三', 3000);
  sm.reset();
  assert.equal(sm.state, STATE.IDLE);
  assert.equal(sm.turns, 0);
  assert.equal(sm.lastTurnAt, null);
});
