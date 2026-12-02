// Driver voice commands in English, Hindi and Tamil (spoken or romanised). Matching is by keyword, so it works
// with any speech engine and fails safe: an unknown phrase opens nothing and asks the driver to try again.

export const VOICE_INTENTS = ['SOS', 'FOOD', 'FUEL', 'BREAK', 'ETA', 'PAPERS', 'MONEY', 'CHECK', 'REACHED', 'HELP', 'TRIP'] as const;
export type VoiceIntent = (typeof VOICE_INTENTS)[number];

// Ordered: SOS first so "help, accident" never resolves to anything else.
const WORDS: Array<[VoiceIntent, string[]]> = [
  ['SOS', ['sos', 'emergency', 'accident', 'bachao', 'madad', 'मदद', 'बचाओ', 'दुर्घटना', 'एक्सीडेंट', 'காப்பாத்து', 'காப்பாற்று', 'விபத்து', 'அவசரம்', 'udhavi', 'உதவி']],
  ['REACHED', ['reached', 'arrived', 'pahunch', 'पहुंच', 'पहुँच', 'vandhuten', 'vandhutten', 'வந்துட்டேன்', 'வந்தடைந்தேன்', 'வந்தாச்சு']],
  ['FOOD', ['food', 'hungry', 'eat', 'meal', 'lunch', 'dinner', 'breakfast', 'dhaba', 'khana', 'khaana', 'खाना', 'भूख', 'ढाबा', 'saapadu', 'sapadu', 'சாப்பாடு', 'பசி', 'உணவு', 'tiffin', 'டிபன்']],
  ['FUEL', ['fuel', 'diesel', 'petrol', 'pump', 'डीजल', 'डीज़ल', 'पेट्रोल', 'டீசல்', 'பெட்ரோல்', 'பங்க்']],
  ['BREAK', ['break', 'rest', 'sleep', 'tired', 'aaram', 'aram', 'आराम', 'नींद', 'थक', 'oyvu', 'ஓய்வு', 'தூக்கம்', 'களைப்பு']],
  ['ETA', ['how far', 'how long', 'eta', 'when', 'kitna door', 'kitni der', 'kab', 'कितना दूर', 'कितनी देर', 'कब', 'evvalavu dooram', 'எவ்வளவு தூரம்', 'எப்போ', 'எப்போது']],
  ['PAPERS', ['papers', 'documents', 'document', 'e-way', 'eway', 'bill', 'licence', 'license', 'kagaz', 'kaagaz', 'कागज', 'काग़ज़', 'दस्तावेज', 'பேப்பர்', 'ஆவணம்', 'ஆவணங்கள்']],
  ['MONEY', ['money', 'payment', 'salary', 'balance', 'paisa', 'paise', 'पैसा', 'पैसे', 'वेतन', 'panam', 'பணம்', 'சம்பளம்', 'காசு']],
  ['CHECK', ['check', 'inspection', 'tyre', 'tire', 'brake', 'जांच', 'जाँच', 'टायर', 'சோதனை', 'டயர்', 'பிரேக்']],
  ['HELP', ['mechanic', 'puncture', 'hospital', 'police', 'parking', 'nearby', 'mistri', 'मिस्त्री', 'पंक्चर', 'अस्पताल', 'पुलिस', 'மெக்கானிக்', 'பஞ்சர்', 'மருத்துவமனை', 'காவல்']],
  ['TRIP', ['trip', 'load', 'route', 'delivery', 'गाड़ी', 'माल', 'சவாரி', 'லோடு', 'டெலிவரி']],
];

export function parseVoiceIntent(text: string): VoiceIntent | null {
  const t = ` ${text.toLowerCase().normalize('NFC').replace(/[.,!?।]/g, ' ').replace(/\s+/g, ' ')} `;
  for (const [intent, words] of WORDS) {
    // Latin words match on word boundaries ("eat" must not match "seat"); Indic words match as substrings (inflections).
    if (words.some((w) => (/^[a-z -]+$/.test(w) ? t.includes(` ${w} `) : t.includes(w)))) return intent;
  }
  return null;
}

export const SPEECH_LANG: Record<string, string> = { en: 'en-IN', hi: 'hi-IN', ta: 'ta-IN' };
