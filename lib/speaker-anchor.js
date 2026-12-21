// Wearer speaker anchoring ("说话人主体"). This is NOT a voiceprint: Doubao
// returns anonymous, per-stream speaker ids. The wearer says the anchor phrase
// and the first speaker id attached to that final is remembered for this ASR
// stream, then used to label later transcript turns as me/them.

const ANCHOR_PHRASES = ['开始吧', '开始对话'];
const STRIP_PUNCTUATION = /[\s,，。.、!！?？;；:：'"“”‘’「」『』()（）\[\]【】<>《》—\-_~～…]/g;

export function normalizeAnchorText(text = '') {
  return String(text || '').replace(STRIP_PUNCTUATION, '').toLowerCase();
}

export function isAnchorPhrase(text = '') {
  if (typeof text !== 'string') return false;
  const normalized = normalizeAnchorText(text);
  return ANCHOR_PHRASES.some((phrase) => normalized.includes(phrase));
}

function normalizeSpeakerId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id >= 0 ? id : -1;
}

export function createSpeakerAnchor() {
  let anchorSpeakerId = -1;

  function isAnchored() {
    return anchorSpeakerId >= 0;
  }

  function speakerFor(speakerId) {
    if (!isAnchored()) return 'them';
    return normalizeSpeakerId(speakerId) === anchorSpeakerId ? 'me' : 'them';
  }

  // accept() must be called for every final transcript.
  // Before anchoring: only an anchor-phrase final with a valid speaker id
  // marks this stream as anchored; other finals are rejected (accepted:false)
  // so the caller does not feed them to the state machine or advice service.
  // After anchoring: accepted:true and speaker is me only for the anchor id.
  function accept({ text = '', speakerId } = {}) {
    const id = normalizeSpeakerId(speakerId);
    if (isAnchored()) {
      return {
        accepted: true,
        anchored: true,
        justAnchored: false,
        speaker: speakerFor(id),
        anchorSpeakerId,
      };
    }
    const phrase = isAnchorPhrase(text);
    if (!phrase || id < 0) {
      return {
        accepted: false,
        anchored: false,
        justAnchored: false,
        speaker: 'them',
        anchorSpeakerId: -1,
        reason: phrase ? 'noSpeakerId' : 'notAnchorPhrase',
      };
    }
    anchorSpeakerId = id;
    return {
      accepted: true,
      anchored: true,
      justAnchored: true,
      speaker: 'me',
      anchorSpeakerId,
    };
  }

  function reset() {
    anchorSpeakerId = -1;
  }

  return {
    accept,
    reset,
    isAnchored,
    speakerFor,
    anchorSpeakerId: () => anchorSpeakerId,
  };
}
