// GenOffice Docs 0688a850 (Apache-2.0), Copyright 2026 Mainfunc, Inc.
import { getLang } from '../i18n/locale'
const labels: Record<string, [string, string, string, string]> = {
  ar: ['تعليم إدخال جدول المحتويات', 'الإدخال', 'معرّف الجدول', 'وضع علامة'],
  cs: ['Označit položku obsahu', 'Položka', 'Identifikátor seznamu', 'Označit'],
  de: ['Eintrag für Inhaltsverzeichnis festlegen', 'Eintrag', 'Verzeichniskennung', 'Festlegen'],
  en: ['Mark Table of Contents Entry', 'Entry', 'Table identifier', 'Mark'],
  es: ['Marcar entrada de tabla de contenido', 'Entrada', 'Identificador de tabla', 'Marcar'],
  fr: ['Marquer une entrée de table des matières', 'Entrée', 'Identificateur de table', 'Marquer'],
  he: ['סימון ערך תוכן עניינים', 'ערך', 'מזהה טבלה', 'סמן'],
  hi: ['विषय-सूची प्रविष्टि चिह्नित करें', 'प्रविष्टि', 'तालिका पहचानकर्ता', 'चिह्नित करें'],
  id: ['Tandai Entri Daftar Isi', 'Entri', 'Pengidentifikasi tabel', 'Tandai'],
  it: ['Segna voce di sommario', 'Voce', 'Identificatore sommario', 'Segna'],
  ja: ['目次項目の登録', '項目', '目次識別子', '登録'],
  ko: ['목차 항목 표시', '항목', '목차 식별자', '표시'],
  ms: ['Tandakan Entri Jadual Kandungan', 'Entri', 'Pengecam jadual', 'Tanda'],
  nl: ['Item voor inhoudsopgave markeren', 'Item', 'Tabel-id', 'Markeren'],
  pl: ['Oznacz wpis spisu treści', 'Wpis', 'Identyfikator spisu', 'Oznacz'],
  pt: ['Marcar entrada de sumário', 'Entrada', 'Identificador de índice', 'Marcar'],
  ru: ['Пометить элемент оглавления', 'Элемент', 'Идентификатор таблицы', 'Пометить'],
  th: ['ทำเครื่องหมายรายการสารบัญ', 'รายการ', 'ตัวระบุตาราง', 'ทำเครื่องหมาย'],
  'zh-TW': ['標記目錄項目', '項目', '目錄識別碼', '標記'],
  zh: ['标记目录项', '条目', '目录标识符', '标记'],
}
export const tocMarkLabels = () => labels[getLang()] ?? labels.en
