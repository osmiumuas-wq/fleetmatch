// Driver app strings. Big, plain words; English, Hindi and Tamil to start (more languages slot in here).

export type Lang = 'en' | 'hi' | 'ta';

const S = {
  appName: { en: 'FleetMatch Driver', hi: 'फ्लीटमैच ड्राइवर', ta: 'ஃப்ளீட்மேட்ச் டிரைவர்' },
  phone: { en: 'Mobile number', hi: 'मोबाइल नंबर', ta: 'மொபைல் எண்' },
  sendOtp: { en: 'Send OTP', hi: 'OTP भेजें', ta: 'OTP அனுப்பு' },
  otp: { en: 'Enter the 6-digit OTP', hi: '6 अंकों का OTP डालें', ta: '6 இலக்க OTP ஐ உள்ளிடவும்' },
  signIn: { en: 'Sign in', hi: 'साइन इन', ta: 'உள்நுழை' },
  consentTitle: { en: 'Your data, your choice', hi: 'आपका डेटा, आपकी मर्ज़ी', ta: 'உங்கள் தரவு, உங்கள் விருப்பம்' },
  consentBody: {
    en: 'FleetMatch uses your location only while a trip is active, to show the cargo owner where the load is and to prove delivery. Photos you take are proof for your payment. You can withdraw consent any time in Me → Privacy.',
    hi: 'फ्लीटमैच आपकी लोकेशन केवल सक्रिय ट्रिप के दौरान लेता है, ताकि माल मालिक को लोड की जगह दिखे और डिलीवरी साबित हो। आपकी फोटो आपके भुगतान का सबूत हैं। आप कभी भी Me → Privacy में सहमति वापस ले सकते हैं।',
    ta: 'பயணம் நடக்கும்போது மட்டுமே ஃப்ளீட்மேட்ச் உங்கள் இருப்பிடத்தைப் பயன்படுத்துகிறது — சரக்கு உரிமையாளருக்கு லோடு எங்கே என்று காட்டவும், டெலிவரியை நிரூபிக்கவும். நீங்கள் எடுக்கும் படங்கள் உங்கள் பணத்திற்கான சான்று. Me → Privacy இல் எப்போது வேண்டுமானாலும் ஒப்புதலைத் திரும்பப் பெறலாம்.',
  },
  agree: { en: 'I agree', hi: 'मैं सहमत हूँ', ta: 'நான் ஒப்புக்கொள்கிறேன்' },
  trip: { en: 'Trip', hi: 'ट्रिप', ta: 'பயணம்' },
  help: { en: 'Help nearby', hi: 'पास में मदद', ta: 'அருகில் உதவி' },
  money: { en: 'Money', hi: 'पैसा', ta: 'பணம்' },
  me: { en: 'Me', hi: 'मैं', ta: 'நான்' },
  noTrip: { en: 'No trip right now', hi: 'अभी कोई ट्रिप नहीं', ta: 'இப்போது பயணம் இல்லை' },
  noTripBody: { en: 'Your fleet will assign the next trip. Look at jobs and help nearby meanwhile.', hi: 'आपका फ्लीट अगली ट्रिप देगा। तब तक नौकरियाँ और पास की मदद देखें।', ta: 'உங்கள் ஃப்ளீட் அடுத்த பயணத்தை ஒதுக்கும். அதுவரை வேலைகள் மற்றும் அருகிலுள்ள உதவியைப் பாருங்கள்.' },
  startTrip: { en: 'Start trip', hi: 'ट्रिप शुरू करें', ta: 'பயணம் தொடங்கு' },
  arrivedPickup: { en: 'Reached pickup', hi: 'पिकअप पर पहुँचा', ta: 'ஏற்றும் இடத்தை அடைந்தேன்' },
  loadPhoto: { en: 'Photo of loaded truck', hi: 'लोड ट्रक की फोटो', ta: 'ஏற்றிய லாரியின் படம்' },
  seal: { en: 'Seal number', hi: 'सील नंबर', ta: 'சீல் எண்' },
  gateOut: { en: 'Leave with load', hi: 'लोड लेकर निकलें', ta: 'லோடுடன் புறப்படு' },
  arrivedDelivery: { en: 'Reached delivery', hi: 'डिलीवरी पर पहुँचा', ta: 'டெலிவரி இடத்தை அடைந்தேன்' },
  halt: { en: 'Stopped? Tell why', hi: 'रुके हैं? कारण बताएँ', ta: 'நின்றீர்களா? காரணம் சொல்லுங்கள்' },
  deliveryCode: { en: 'Show delivery code', hi: 'डिलीवरी कोड दिखाएँ', ta: 'டெலிவரி குறியீட்டைக் காட்டு' },
  lrPhoto: { en: 'Photo of signed LR', hi: 'साइन LR की फोटो', ta: 'கையொப்பமிட்ட LR படம்' },
  waitingClearance: { en: 'Waiting for documents check. Do not leave yet.', hi: 'दस्तावेज़ जाँच बाकी है। अभी न निकलें।', ta: 'ஆவணச் சரிபார்ப்பு நிலுவையில். இன்னும் புறப்பட வேண்டாம்.' },
  redHold: { en: 'STOP — e-way bill not active. Do not leave the gate.', hi: 'रुकें — ई-वे बिल सक्रिय नहीं। गेट से बाहर न जाएँ।', ta: 'நில்லுங்கள் — இ-வே பில் செயலில் இல்லை. வாயிலை விட்டு வெளியேற வேண்டாம்.' },
  driving: { en: 'Stop the truck to use the app', hi: 'ऐप चलाने के लिए ट्रक रोकें', ta: 'ஆப்பைப் பயன்படுத்த லாரியை நிறுத்துங்கள்' },
  sos: { en: 'SOS', hi: 'SOS', ta: 'SOS' },
  sosAsk: { en: 'What happened?', hi: 'क्या हुआ?', ta: 'என்ன நடந்தது?' },
  sosSent: { en: 'Help is coming. Your fleet and FleetMatch have been alerted.', hi: 'मदद आ रही है। आपके फ्लीट और फ्लीटमैच को सूचना दी गई है।', ta: 'உதவி வருகிறது. உங்கள் ஃப்ளீட் மற்றும் ஃப்ளீட்மேட்சுக்கு தகவல் அனுப்பப்பட்டது.' },
  pending: { en: 'waiting to send', hi: 'भेजना बाकी', ta: 'அனுப்ப காத்திருக்கிறது' },
  synced: { en: 'All sent', hi: 'सब भेज दिया', ta: 'அனைத்தும் அனுப்பப்பட்டது' },
  offline: { en: 'No signal — saved on phone', hi: 'सिग्नल नहीं — फोन में सेव', ta: 'சிக்னல் இல்லை — போனில் சேமிக்கப்பட்டது' },
  reshoot: { en: 'Photo not accepted — take it again', hi: 'फोटो स्वीकार नहीं — दोबारा लें', ta: 'படம் ஏற்கப்படவில்லை — மீண்டும் எடுக்கவும்' },
  earnedMonth: { en: 'Earned this month', hi: 'इस महीने कमाई', ta: 'இந்த மாத வருமானம்' },
  spentMonth: { en: 'Spent this month', hi: 'इस महीने खर्च', ta: 'இந்த மாத செலவு' },
  addExpense: { en: 'Add expense', hi: 'खर्च जोड़ें', ta: 'செலவைச் சேர்' },
  family: { en: 'Family connect', hi: 'परिवार से जुड़ें', ta: 'குடும்ப இணைப்பு' },
  language: { en: 'Language', hi: 'भाषा', ta: 'மொழி' },
  jobs: { en: 'Jobs', hi: 'नौकरियाँ', ta: 'வேலைகள்' },
  signOut: { en: 'Sign out', hi: 'साइन आउट', ta: 'வெளியேறு' },
  roadReports: { en: 'Road reports ahead', hi: 'आगे सड़क की जानकारी', ta: 'முன்னால் சாலை தகவல்' },
  report: { en: 'Report road', hi: 'सड़क की सूचना दें', ta: 'சாலை தகவல் அனுப்பு' },
  order: { en: 'Order', hi: 'ऑर्डर', ta: 'ஆர்டர்' },
  cancel: { en: 'Cancel', hi: 'रद्द करें', ta: 'ரத்து' },
  save: { en: 'Save', hi: 'सेव करें', ta: 'சேமி' },
} as const;

export type Key = keyof typeof S;
export const t = (lang: Lang, k: Key) => S[k][lang] ?? S[k].en;

export const HALT_LABEL: Record<string, Record<Lang, string>> = {
  POLICE_DIVERSION: { en: 'Police / diversion', hi: 'पुलिस / डायवर्जन', ta: 'போலீஸ் / மாற்றுப்பாதை' },
  NO_ENTRY_HOLD: { en: 'No-entry hours', hi: 'नो-एंट्री समय', ta: 'நுழைவு தடை நேரம்' },
  MECHANICAL_BREAKDOWN: { en: 'Breakdown', hi: 'गाड़ी खराब', ta: 'வண்டி பழுது' },
  WEATHER_QUEUE_DELAY: { en: 'Weather / queue', hi: 'मौसम / लाइन', ta: 'வானிலை / வரிசை' },
  REST_BREAK: { en: 'Rest break', hi: 'आराम', ta: 'ஓய்வு' },
  ACCIDENT: { en: 'Accident', hi: 'दुर्घटना', ta: 'விபத்து' },
  MEDICAL: { en: 'Medical', hi: 'तबीयत', ta: 'மருத்துவம்' },
  OTHER: { en: 'Other', hi: 'अन्य', ta: 'மற்றவை' },
};
