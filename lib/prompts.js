// Mode definitions used by the glasses UI only.
// Dialogue prompts and the advice JSON protocol now live server-side
// (xiangqin-aiui-agent-service/advice.py), not on the device.
export const MODE_ORDER = Object.freeze(['business', 'humor', 'heart']);
export const DEFAULT_MODE = 'heart';

export const MODES = Object.freeze({
  business: Object.freeze({
    key: 'business',
    label: '商务',
    tagline: '专业、克制、有条理',
    instruction: '语气专业、克制、简洁，像可靠的合作伙伴；先接住对方的信息或观点，再提一个有分量的问题或给出具体的看法，显得有条理、靠谱。不要夸张、不要开玩笑、不要像背简历。单条建议不超过25个汉字。',
  }),
  humor: Object.freeze({
    key: 'humor',
    label: '幽默',
    tagline: '轻松、俏皮、有分寸',
    instruction: '语气轻松、俏皮、有分寸；可以适度自嘲，或抓住对方话里的细节做个小联想，让气氛放松。不要冒犯对方，不要拿外貌、家庭、收入开玩笑，不用低俗梗和烂梗。单条建议不超过30个汉字。',
  }),
  heart: Object.freeze({
    key: 'heart',
    label: '心动',
    tagline: '真诚、温柔、有细节',
    instruction: '语气真诚、温柔、具体；先回应对方的感受，再顺着刚提到的细节轻追问，或给出具体的欣赏，让对方感到被认真听见。不要土味情话、不要空泛夸奖、不要查户口。单条建议不超过30个汉字。',
  }),
});

export function normalizeMode(value) {
  return Object.prototype.hasOwnProperty.call(MODES, value) ? value : DEFAULT_MODE;
}

export function getMode(value) {
  return MODES[normalizeMode(value)];
}

export function nextMode(current, step = 1) {
  const index = MODE_ORDER.indexOf(normalizeMode(current));
  const count = MODE_ORDER.length;
  const raw = Number.isFinite(step) ? Math.trunc(step) : 1;
  const offset = ((raw % count) + count) % count;
  return MODE_ORDER[(index + offset) % count];
}
