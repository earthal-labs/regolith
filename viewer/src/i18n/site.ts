// Words the viewer hands the library's portal as props, before a language is chosen. Each is given once per language
// and the library shows the one on screen. They can't wait for a pack to download, so they live here, in every
// language at once; the test keeps them in step with the packs.
type InEveryLanguage = Record<"en" | "de" | "fr" | "es" | "pt" | "zh" | "ja" | "ar" | "hi", string>;

/** Organization > Deployment: the tab's name. The same words as `receipt.title`. */
export const DEPLOYMENT_TAB: InEveryLanguage = {
  en: "Deployment",
  de: "Installation",
  fr: "Déploiement",
  es: "Implementación",
  pt: "Implantação",
  zh: "部署",
  ja: "デプロイ",
  ar: "التثبيت",
  hi: "डिप्लॉयमेंट",
};

/** What a fresh install's Home and Datasets say until an administrator designs the home page (Organization > Site > Home page). */
export const HOME_DEFAULTS: { title: InEveryLanguage; tagline: InEveryLanguage } = {
  title: {
    en: "Start exploring.",
    de: "Entdecken Sie los.",
    fr: "Commencez à explorer.",
    es: "Empiece a explorar.",
    pt: "Comece a explorar.",
    zh: "开始探索。",
    ja: "探索を始めましょう。",
    ar: "ابدأ الاستكشاف.",
    hi: "खोजना शुरू करें।",
  },
  tagline: {
    en: "Search public maps and data, view them in seconds, and download them for your own use.",
    de: "Durchsuchen Sie öffentliche Karten und Daten, sehen Sie sie in Sekunden an und laden Sie sie für eigene Zwecke herunter.",
    fr: "Recherchez des cartes et des données publiques, affichez-les en quelques secondes et téléchargez-les pour votre propre usage.",
    es: "Busque mapas y datos públicos, véalos en segundos y descárguelos para su propio uso.",
    pt: "Pesquise mapas e dados públicos, visualize-os em segundos e baixe-os para uso próprio.",
    zh: "搜索公开的地图和数据，几秒内即可查看，并可下载供自己使用。",
    ja: "公開されている地図とデータを検索し、数秒で表示して、ご自身の用途にダウンロードできます。",
    ar: "ابحث في الخرائط والبيانات العامة، واعرضها في ثوانٍ، ونزّلها لاستخدامك الخاص.",
    hi: "सार्वजनिक मानचित्र और डेटा खोजें, उन्हें कुछ ही सेकंड में देखें और अपने उपयोग के लिए डाउनलोड करें।",
  },
};
