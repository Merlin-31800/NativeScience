// Adapted from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
import { getLang } from "../i18n/locale";

const labels = {
  ar: {
    ConvertNote:
      "معادلة MathType — سيؤدي الحفظ إلى تحويلها إلى معادلة Word أصلية (OMML).",
    ConvertAction: "تحويل وتحديث",
    EditHint: "معادلة MathType (انقر نقرًا مزدوجًا للتحرير أو التحويل)",
  },
  cs: {
    ConvertNote:
      "Rovnice MathType — uložením se převede na nativní rovnici aplikace Word (OMML).",
    ConvertAction: "Převést a aktualizovat",
    EditHint: "Rovnice MathType (upravíte nebo převedete poklepáním)",
  },
  de: {
    ConvertNote:
      "MathType-Formel — beim Speichern wird sie in eine native Word-Formel (OMML) umgewandelt.",
    ConvertAction: "Umwandeln & aktualisieren",
    EditHint: "MathType-Formel (Doppelklick zum Bearbeiten oder Umwandeln)",
  },
  en: {
    ConvertNote:
      "MathType equation — saving converts it to a native Word equation (OMML).",
    ConvertAction: "Convert & Update",
    EditHint: "MathType equation (double-click to edit or convert)",
  },
  es: {
    ConvertNote:
      "Ecuación de MathType — al guardar se convertirá en una ecuación nativa de Word (OMML).",
    ConvertAction: "Convertir y actualizar",
    EditHint: "Ecuación de MathType (doble clic para editar o convertir)",
  },
  fr: {
    ConvertNote:
      "Équation MathType — l’enregistrement la convertit en équation Word native (OMML).",
    ConvertAction: "Convertir et mettre à jour",
    EditHint: "Équation MathType (double-cliquez pour modifier ou convertir)",
  },
  he: {
    ConvertNote:
      "משוואת MathType — שמירה תמיר אותה למשוואת Word מובנית (OMML).",
    ConvertAction: "המר ועדכן",
    EditHint: "משוואת MathType (לחיצה כפולה לעריכה או המרה)",
  },
  hi: {
    ConvertNote:
      "MathType समीकरण — सहेजने पर यह मूल Word समीकरण (OMML) में बदल जाएगा।",
    ConvertAction: "रूपांतरित करें और अपडेट करें",
    EditHint:
      "MathType समीकरण (संपादित या रूपांतरित करने के लिए डबल-क्लिक करें)",
  },
  hu: {
    ConvertNote:
      "MathType-egyenlet — a mentés natív Word-egyenletté (OMML) alakítja át.",
    ConvertAction: "Átalakítás és frissítés",
    EditHint:
      "MathType-egyenlet (dupla kattintással szerkeszthető vagy átalakítható)",
  },
  id: {
    ConvertNote:
      "Persamaan MathType — menyimpan akan mengonversinya menjadi persamaan Word asli (OMML).",
    ConvertAction: "Konversi & Perbarui",
    EditHint:
      "Persamaan MathType (klik dua kali untuk mengedit atau mengonversi)",
  },
  it: {
    ConvertNote:
      "Equazione MathType — il salvataggio la converte in un’equazione Word nativa (OMML).",
    ConvertAction: "Converti e aggiorna",
    EditHint: "Equazione MathType (doppio clic per modificare o convertire)",
  },
  ja: {
    ConvertNote:
      "MathType 数式 — 保存するとネイティブ Word 数式 (OMML) に変換されます。",
    ConvertAction: "変換して更新",
    EditHint: "MathType 数式(ダブルクリックで編集または変換)",
  },
  ko: {
    ConvertNote:
      "MathType 수식 — 저장하면 기본 Word 수식(OMML)으로 변환됩니다.",
    ConvertAction: "변환 및 업데이트",
    EditHint: "MathType 수식(두 번 클릭하여 편집 또는 변환)",
  },
  ms: {
    ConvertNote:
      "Persamaan MathType — menyimpan akan menukarkannya kepada persamaan Word asli (OMML).",
    ConvertAction: "Tukar & Kemas Kini",
    EditHint: "Persamaan MathType (dwiklik untuk edit atau tukar)",
  },
  nl: {
    ConvertNote:
      "MathType-vergelijking — opslaan zet deze om naar een standaard Word-vergelijking (OMML).",
    ConvertAction: "Omzetten en bijwerken",
    EditHint:
      "MathType-vergelijking (dubbelklik om te bewerken of om te zetten)",
  },
  pl: {
    ConvertNote:
      "Równanie MathType — zapisanie przekształci je w natywne równanie programu Word (OMML).",
    ConvertAction: "Konwertuj i aktualizuj",
    EditHint:
      "Równanie MathType (kliknij dwukrotnie, aby edytować lub konwertować)",
  },
  pt: {
    ConvertNote:
      "Equação do MathType — salvar converte para uma equação nativa do Word (OMML).",
    ConvertAction: "Converter e atualizar",
    EditHint:
      "Equação do MathType (clique duas vezes para editar ou converter)",
  },
  ru: {
    ConvertNote:
      "Уравнение MathType — сохранение преобразует его во встроенное уравнение Word (OMML).",
    ConvertAction: "Преобразовать и обновить",
    EditHint:
      "Уравнение MathType (дважды щелкните для изменения или преобразования)",
  },
  th: {
    ConvertNote:
      "สมการ MathType — การบันทึกจะแปลงเป็นสมการ Word ดั้งเดิม (OMML)",
    ConvertAction: "แปลงและอัปเดต",
    EditHint: "สมการ MathType (ดับเบิลคลิกเพื่อแก้ไขหรือแปลง)",
  },
  tr: {
    ConvertNote:
      "MathType denklemi — kaydetmek bunu yerel bir Word denklemine (OMML) dönüştürür.",
    ConvertAction: "Dönüştür ve Güncelle",
    EditHint:
      "MathType denklemi (düzenlemek veya dönüştürmek için çift tıklayın)",
  },
  vi: {
    ConvertNote:
      "Công thức MathType — lưu lại sẽ chuyển đổi thành công thức Word gốc (OMML).",
    ConvertAction: "Chuyển đổi & Cập nhật",
    EditHint: "Công thức MathType (nhấp đúp để chỉnh sửa hoặc chuyển đổi)",
  },
  "zh-TW": {
    ConvertNote: "MathType 方程式 — 儲存後將轉換為原生 Word 方程式 (OMML)。",
    ConvertAction: "轉換並更新",
    EditHint: "MathType 方程式(按兩下編輯或轉換為原生方程式)",
  },
  zh: {
    ConvertNote: "MathType 公式 — 保存后将转换为原生 Word 公式 (OMML)。",
    ConvertAction: "转换并更新",
    EditHint: "MathType 公式(双击编辑或转换为原生公式)",
  },
};

export function mathTypeLabels() {
  return labels[getLang()];
}
