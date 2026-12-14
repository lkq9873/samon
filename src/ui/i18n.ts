/**
 * Interface text in English, Chinese and Japanese.
 *
 * Elements are bound to message keys (`bindText`, `bindLabel`, `bindTip`) so
 * that the whole interface can switch language in place.
 */

export type Lang = 'en' | 'zh' | 'ja';

export const LANGS: readonly { id: Lang; name: string }[] = [
  { id: 'zh', name: '中文' },
  { id: 'en', name: 'English' },
  { id: 'ja', name: '日本語' },
];

const en = {
  tagline: 'A zen garden for your browser',

  rake: 'Rake',
  smooth: 'Smooth',
  stone: 'Stone',
  undo: 'Undo',
  redo: 'Redo',
  patterns: 'Patterns',
  light: 'Light',
  soundOn: 'Sound: on',
  soundOff: 'Sound: off',
  share: 'Share',
  saveImage: 'Save image',
  more: 'More',
  close: 'Close',

  tines: 'Tines',
  spacing: 'Spacing',
  width: 'Width',
  shape: 'Shape',
  upright: 'Upright',
  reclining: 'Reclining',
  rounded: 'Rounded',
  size: 'Size',
  moss: 'Moss',
  moss0: 'No moss',
  moss1: 'A little moss',
  moss2: 'Mossy',
  moss3: 'Thick moss',
  newShape: 'Another shape',
  remove: 'Remove',
  stoneHint: 'Tap the sand to set a stone. Tap a stone to move or change it.',
  stoneSelected: 'Drag the stone to move it; drag the ring to turn it.',

  patternsTitle: 'Rake a pattern',
  patLines: 'Straight',
  patAcross: 'Across',
  patDiagonal: 'Slanting',
  patWaves: 'Flowing water',
  patRings: 'Ripples round the stones',
  patLevel: 'Level the sand',

  lightTitle: 'Time of day',
  followClock: 'Follow the clock',
  night: 'Night',
  dawn: 'Dawn',
  morning: 'Morning',
  midday: 'Midday',
  afternoon: 'Afternoon',
  dusk: 'Dusk',
  evening: 'Evening',

  shareTitle: 'Share this garden',
  shareText:
    'The link holds the whole garden. Whoever opens it watches it being raked, stroke by stroke. Nothing is uploaded.',
  copyLink: 'Copy link',
  copied: 'Copied',
  shareVia: 'Share…',
  shareLong:
    'This garden is intricate, so its link is long ({size} KB). Some apps may cut it short.',
  shareEmpty: 'Rake something first — there is nothing to share yet.',
  shareMessage: 'A zen garden I raked',

  saveTitle: 'Save as an image',
  saveView: 'This view',
  saveDesktop: 'Desktop wallpaper',
  saveLarge: 'Large print',
  savePhone: 'Phone wallpaper',
  saved: 'Image saved',
  saveFailed: 'The image could not be made',

  newGarden: 'New garden',
  gardens: 'Gardens',
  presetIslands: 'Islands',
  presetStillWater: 'Still water',
  presetEmptyCourt: 'Empty court',
  replay: 'Watch it being raked',
  language: 'Language',
  fullscreen: 'Full screen',
  about: 'About',
  restore: 'Bring back my previous garden',
  restored: 'Your previous garden is back',
  undoAction: 'Undo',

  replaying: 'Raking…',
  skip: 'Skip',
  sharedGarden: 'A garden shared with you. It is yours to rake.',
  setAside: 'Your own garden has been set aside. You can bring it back from the menu.',
  badLink: 'This link does not hold a garden that can be opened.',
  full: 'This garden cannot hold any more strokes. Level the sand to begin again.',
  stonesFull: 'A garden holds at most {n} stones.',
  firstHint: 'Drag across the sand to rake it.',
  noWebgl: 'Samon needs WebGL 2, which this browser does not provide.',
  contextLost: 'The graphics context was lost. Reload the page if the garden does not come back.',

  aboutBody1:
    'Samon (砂紋) are the patterns raked into the gravel of a Japanese dry garden. Rake the sand, set a few stones, and watch the light of the day move across them.',
  aboutBody2:
    'Your garden is kept in this browser only. A share link carries the whole garden inside it — there is no server.',
  shortcuts: 'Keys',
  keyTools: 'rake · smooth · stone',
  keyUndo: 'undo · redo',
  keyTines: 'fewer · more tines',
  keySound: 'sound',
  keyDelete: 'remove the selected stone',
  source: 'Source code',
  canvasLabel: 'Zen garden. Drag across the sand to rake it.',
};

export type MessageKey = keyof typeof en;

const zh: Record<MessageKey, string> = {
  tagline: '浏览器里的枯山水',

  rake: '耙',
  smooth: '抹平',
  stone: '石',
  undo: '撤销',
  redo: '重做',
  patterns: '纹样',
  light: '光线',
  soundOn: '声音：开',
  soundOff: '声音：关',
  share: '分享',
  saveImage: '保存图片',
  more: '更多',
  close: '关闭',

  tines: '齿数',
  spacing: '齿距',
  width: '宽度',
  shape: '形状',
  upright: '立石',
  reclining: '卧石',
  rounded: '圆石',
  size: '大小',
  moss: '苔藓',
  moss0: '无苔',
  moss1: '少许青苔',
  moss2: '半覆青苔',
  moss3: '厚苔',
  newShape: '换个形状',
  remove: '移除',
  stoneHint: '点沙面放一块石头；点石头可以移动或调整它。',
  stoneSelected: '拖动石头可以移动，拖动圆环可以转向。',

  patternsTitle: '耙出纹样',
  patLines: '直线纹',
  patAcross: '横纹',
  patDiagonal: '斜纹',
  patWaves: '流水纹',
  patRings: '绕石水纹',
  patLevel: '抹平沙面',

  lightTitle: '时辰',
  followClock: '跟随当地时间',
  night: '夜',
  dawn: '黎明',
  morning: '上午',
  midday: '正午',
  afternoon: '午后',
  dusk: '黄昏',
  evening: '入夜',

  shareTitle: '分享这座庭院',
  shareText: '链接里装着整座庭院。打开的人会看到它被一笔一笔耙出来。不会上传任何数据。',
  copyLink: '复制链接',
  copied: '已复制',
  shareVia: '分享…',
  shareLong: '这座庭院很繁复，链接比较长（{size} KB），有些应用可能会把它截断。',
  shareEmpty: '先耙几笔吧，现在还没有可分享的内容。',
  shareMessage: '我耙的一座枯山水',

  saveTitle: '保存为图片',
  saveView: '当前画面',
  saveDesktop: '桌面壁纸',
  saveLarge: '大幅输出',
  savePhone: '手机壁纸',
  saved: '图片已保存',
  saveFailed: '图片生成失败',

  newGarden: '新庭院',
  gardens: '庭院范例',
  presetIslands: '群岛',
  presetStillWater: '静水',
  presetEmptyCourt: '空庭',
  replay: '看它被耙出来',
  language: '语言',
  fullscreen: '全屏',
  about: '关于',
  restore: '找回上一座庭院',
  restored: '上一座庭院回来了',
  undoAction: '撤销',

  replaying: '正在耙…',
  skip: '跳过',
  sharedGarden: '这是别人分享给你的庭院，你可以接着耙。',
  setAside: '你原来的庭院已经留存，可以在菜单里找回。',
  badLink: '这个链接里的庭院打不开。',
  full: '这座庭院已经画满了。抹平沙面后可以重新开始。',
  stonesFull: '一座庭院最多放 {n} 块石头。',
  firstHint: '在沙面上拖动，就能耙出纹路。',
  noWebgl: '砂紋需要 WebGL 2，而当前浏览器不支持。',
  contextLost: '图形上下文丢失了。如果庭院没有恢复，请刷新页面。',

  aboutBody1:
    '砂紋（さもん）是日本枯山水里用耙在白砂上梳出的纹路。耙一耙沙，摆几块石头，看一天的光线从它们身上慢慢移过。',
  aboutBody2: '你的庭院只保存在这个浏览器里。分享链接本身就装着整座庭院——没有服务器。',
  shortcuts: '快捷键',
  keyTools: '耙 · 抹平 · 石',
  keyUndo: '撤销 · 重做',
  keyTines: '减少 · 增加齿数',
  keySound: '声音',
  keyDelete: '移除选中的石头',
  source: '源代码',
  canvasLabel: '枯山水庭院。在沙面上拖动即可耙沙。',
};

const ja: Record<MessageKey, string> = {
  tagline: 'ブラウザの枯山水',

  rake: '熊手',
  smooth: 'ならす',
  stone: '石',
  undo: '元に戻す',
  redo: 'やり直す',
  patterns: '砂紋',
  light: '光',
  soundOn: '音：オン',
  soundOff: '音：オフ',
  share: '共有',
  saveImage: '画像を保存',
  more: 'その他',
  close: '閉じる',

  tines: '歯の数',
  spacing: '歯の間隔',
  width: '幅',
  shape: '形',
  upright: '立石',
  reclining: '臥石',
  rounded: '丸石',
  size: '大きさ',
  moss: '苔',
  moss0: '苔なし',
  moss1: '苔を少し',
  moss2: '苔むした',
  moss3: '厚い苔',
  newShape: '別の形にする',
  remove: '取り除く',
  stoneHint: '砂をタップすると石を置けます。石をタップすると動かしたり変えたりできます。',
  stoneSelected: '石をドラッグして移動、輪をドラッグして向きを変えます。',

  patternsTitle: '砂紋を引く',
  patLines: '直線紋',
  patAcross: '横の直線紋',
  patDiagonal: '斜めの直線紋',
  patWaves: '流水紋',
  patRings: '石を囲む水紋',
  patLevel: '砂をならす',

  lightTitle: '時刻',
  followClock: '現在の時刻に合わせる',
  night: '夜',
  dawn: '夜明け',
  morning: '朝',
  midday: '真昼',
  afternoon: '午後',
  dusk: '夕暮れ',
  evening: '宵',

  shareTitle: 'この庭を共有',
  shareText:
    'リンクの中に庭がまるごと入っています。開いた人は、一筆ずつ砂紋が引かれていく様子を見られます。データはどこにも送信されません。',
  copyLink: 'リンクをコピー',
  copied: 'コピーしました',
  shareVia: '共有…',
  shareLong:
    'この庭は細かく描き込まれているため、リンクが長くなっています（{size} KB）。アプリによっては途中で切れることがあります。',
  shareEmpty: 'まだ共有できるものがありません。まずは砂紋を引いてみましょう。',
  shareMessage: '枯山水の庭をつくりました',

  saveTitle: '画像として保存',
  saveView: '現在の画面',
  saveDesktop: 'デスクトップの壁紙',
  saveLarge: '大きなサイズ',
  savePhone: 'スマートフォンの壁紙',
  saved: '画像を保存しました',
  saveFailed: '画像を作成できませんでした',

  newGarden: '新しい庭',
  gardens: '庭の見本',
  presetIslands: '島々',
  presetStillWater: '静水',
  presetEmptyCourt: '空庭',
  replay: '砂紋が引かれる様子を見る',
  language: '言語',
  fullscreen: '全画面表示',
  about: 'このアプリについて',
  restore: '前の庭に戻す',
  restored: '前の庭に戻しました',
  undoAction: '元に戻す',

  replaying: '砂紋を引いています…',
  skip: 'スキップ',
  sharedGarden: '共有された庭です。続きを自由に描けます。',
  setAside: 'あなたの庭は取っておいてあります。メニューから戻せます。',
  badLink: 'このリンクの庭は開けませんでした。',
  full: 'これ以上は描き込めません。砂をならすと、また始められます。',
  stonesFull: '石は {n} 個まで置けます。',
  firstHint: '砂の上をドラッグすると、砂紋が引けます。',
  noWebgl: '砂紋には WebGL 2 が必要ですが、このブラウザでは利用できません。',
  contextLost:
    'グラフィックスのコンテキストが失われました。庭が戻らない場合は、ページを再読み込みしてください。',

  aboutBody1:
    '砂紋（さもん）は、枯山水の白砂に熊手で引く模様のことです。砂を引き、石を据え、一日の光がその上を移ろうのを眺めてください。',
  aboutBody2:
    '庭はこのブラウザの中にだけ保存されます。共有リンクには庭そのものが入っており、サーバーはありません。',
  shortcuts: 'キー操作',
  keyTools: '熊手 · ならす · 石',
  keyUndo: '元に戻す · やり直す',
  keyTines: '歯を減らす · 増やす',
  keySound: '音',
  keyDelete: '選択中の石を取り除く',
  source: 'ソースコード',
  canvasLabel: '枯山水の庭。砂の上をドラッグすると砂紋が引けます。',
};

const MESSAGES: Record<Lang, Record<MessageKey, string>> = { en, zh, ja };

let current: Lang = 'en';
const listeners = new Set<() => void>();

/** The language a visitor most likely reads, from the browser's preferences. */
export function detectLang(preferred: readonly string[] = navigator.languages ?? []): Lang {
  for (const tag of preferred) {
    const base = tag.toLowerCase().split('-')[0];
    if (base === 'zh' || base === 'en' || base === 'ja') return base;
  }
  return 'en';
}

export function isLang(value: unknown): value is Lang {
  return value === 'en' || value === 'zh' || value === 'ja';
}

export function getLang(): Lang {
  return current;
}

/** Switch language and re-render every bound element. */
export function setLang(lang: Lang): void {
  current = lang;
  document.documentElement.lang = lang === 'zh' ? 'zh-Hans' : lang;
  refresh(document.body);
  for (const fn of listeners) fn();
}

export function onLangChange(fn: () => void): void {
  listeners.add(fn);
}

/** Look up a message, filling `{name}` placeholders from `vars`. */
export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  let text = MESSAGES[current][key];
  if (vars) {
    for (const [name, value] of Object.entries(vars))
      text = text.replace(`{${name}}`, String(value));
  }
  return text;
}

/** Keep an element's text in step with the language. */
export function bindText<T extends HTMLElement>(el: T, key: MessageKey): T {
  el.dataset.i18n = key;
  el.textContent = t(key);
  return el;
}

/** Keep an element's accessible name in step with the language. */
export function bindLabel<T extends HTMLElement>(el: T, key: MessageKey): T {
  el.dataset.i18nLabel = key;
  applyLabel(el);
  return el;
}

/**
 * Like `bindLabel`, and the name also shows as a tooltip (`data-tip`), with
 * an optional keyboard hint after it.
 */
export function bindTip<T extends HTMLElement>(el: T, key: MessageKey, keys?: string): T {
  el.dataset.tip = '';
  if (keys) el.dataset.keys = keys;
  return bindLabel(el, key);
}

function applyLabel(el: HTMLElement): void {
  const label = t(el.dataset.i18nLabel as MessageKey);
  el.setAttribute('aria-label', label);
  if (el.dataset.tip !== undefined) {
    el.dataset.tip = el.dataset.keys ? `${label} · ${el.dataset.keys}` : label;
  }
}

function refresh(root: HTMLElement): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n as MessageKey);
  }
  for (const el of root.querySelectorAll<HTMLElement>('[data-i18n-label]')) applyLabel(el);
}
