/* 通用 UI 组件：图标、弹窗、红笔批改标记、富文本、密码输入框、容量条、轻提示 */
window.S = window.S || {}
S.components = {}
;(function () {
  const { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } = Vue

  /* ---------- 图标（24px 网格线性图标） ---------- */
  const ICONS = {
    home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
    plus: 'M12 5v14M5 12h14',
    book: 'M4 19V5a2 2 0 0 1 2-2h14v14H6a2 2 0 0 0-2 2 2 2 0 0 0 2 2h14M8 7h8',
    storage: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
    message: 'M4 5h16v11H9l-5 4z',
    chip: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
    users: 'M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM21 20v-1a4 4 0 0 0-3-3.9M16 4.1a3.5 3.5 0 0 1 0 6.8',
    ticket: 'M3 7h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4zM15 7v10',
    inbox: 'M3 13h5l1.5 3h5l1.5-3h5M5.5 5h13l2.5 8v6H3v-6z',
    logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11',
    upload: 'M12 15V4M7 9l5-5 5 5M4 15v5h16v-5',
    folder: 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    file: 'M6 3h8l4 4v14H6zM14 3v4h4',
    check: 'M5 12.5l4.5 4.5L19 7',
    x: 'M6 6l12 12M18 6 6 18',
    clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
    trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
    copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
    eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    eyeOff: 'M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7c1.8 0 3.4-.5 4.8-1.3M9.9 9.9a3 3 0 0 0 4.2 4.2',
    refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
    left: 'M15 6l-6 6 6 6',
    right: 'M9 6l6 6-6 6',
    globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z',
    board: 'M3 4h18v12H3zM7 20l5-4 5 4M7 9h6',
    notebook: 'M6 3h13v18H6zM10 3v18M3 7h3M3 12h3M3 17h3',
    send: 'M4 12 20 4l-6 16-3-7z',
    sparkle: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z',
    sliders: 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h12M20 18h0M15 4v4M9 10v4M18 16v4',
    alert: 'M12 3.5 2.5 20h19zM12 10v4.5M12 17.2v.3',
    info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5.5M12 7.8v.3',
    lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
    target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
    pen: 'M4 20l4.2-1L19 8.2 15.8 5 5 15.8zM13.8 7l3.2 3.2',
    menu: 'M4 7h16M4 12h16M4 17h16',
    play: 'M7 4.5v15l12.5-7.5z',
    layers: 'M12 3 2 8l10 5 10-5zM2 13l10 5 10-5',
    dots: 'M5 12h.01M12 12h.01M19 12h.01',
  }
  S.components.Icon = {
    props: { name: String, size: { type: [Number, String], default: 20 } },
    computed: { d() { return ICONS[this.name] ?? ICONS.dots } },
    template: '<svg class="icon" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path :d="d"/></svg>',
  }

  /* ---------- 红笔批改标记（手绘感的 SVG 路径 + 描线动画） ---------- */
  function polyline(points) {
    return 'M' + points.map(([x, y]) => x.toFixed(1) + ' ' + y.toFixed(1)).join(' L')
  }
  function circlePath(seed = 1) {
    const pts = []
    const start = -1.95
    for (let i = 0; i <= 140; i++) {
      const t = i / 140
      const a = start + t * Math.PI * 2 * 1.1
      const wobble = 1 + 0.035 * Math.sin(a * 3 + seed) + t * 0.05
      pts.push([60 + 47 * wobble * Math.cos(a), 60 + 43 * wobble * Math.sin(a)])
    }
    return polyline(pts)
  }
  function hanamaruPath() {
    const pts = []
    for (let i = 0; i <= 110; i++) {
      const t = i / 110
      const a = t * Math.PI * 2 * 2.15 - Math.PI / 2
      const r = 3 + t * 21
      pts.push([60 + r * Math.cos(a), 60 + r * Math.sin(a) * 0.92])
    }
    for (let i = 0; i <= 420; i++) {
      const th = i / 420 * Math.PI * 2 * 1.02 + 0.45
      pts.push([60 + 35 * Math.cos(th) + 13 * Math.cos(7 * th), 60 + 33 * Math.sin(th) + 13 * Math.sin(7 * th)])
    }
    return polyline(pts)
  }
  const PATHS = {
    circle: circlePath(1.3),
    check: 'M18 60 C 28 68, 36 80, 44 96 C 60 62, 80 34, 106 14',
    hanamaru: hanamaruPath(),
    dash: 'M28 62 C 48 58, 72 60, 94 57',
  }
  S.components.PenMark = {
    props: { type: { type: String, default: 'circle' }, size: { type: [Number, String], default: 120 }, animate: { type: Boolean, default: true }, label: String },
    computed: {
      d() { return PATHS[this.type] },
      width() { return this.type === 'hanamaru' ? 4.2 : this.type === 'circle' ? 6 : 7 },
    },
    template: `<svg class="pen-mark" :class="['pen-mark--' + type, { 'pen-mark--draw': animate }]" :width="size" :height="size" viewBox="0 0 120 120"
      :role="label ? 'img' : null" :aria-label="label || null" :aria-hidden="label ? null : 'true'">
      <path :d="d" pathLength="1" fill="none" stroke="currentColor" :stroke-width="width" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  }

  /* ---------- 富文本（只支持代码块、行内代码、加粗；先转义再渲染，避免 XSS） ---------- */
  const esc = (s) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  S.renderRich = (text, inlineOnly = false) => {
    if (!text) return ''
    const parts = String(text).split(/```(\w*)\n([\s\S]*?)```/g)
    let html = ''
    for (let i = 0; i < parts.length; i++) {
      const mod = i % 3
      if (mod === 0) {
        const chunk = parts[i].trim()
        if (!chunk) continue
        html += inlineOnly ? inline(chunk).replace(/\n/g, '<br>')
          : chunk.split(/\n{2,}/).map(par => '<p>' + inline(par).replace(/\n/g, '<br>') + '</p>').join('')
      } else if (mod === 2) {
        html += '<pre class="code" data-lang="' + esc(parts[i - 1] || '') + '"><code>' + esc(parts[i].replace(/\n$/, '')) + '</code></pre>'
      }
    }
    return html
  }
  S.components.RichText = {
    props: { text: [String, Object], inline: Boolean, tag: { type: String, default: 'div' } },
    computed: { html() { return S.renderRich(typeof this.text === 'object' ? S.L(this.text) : this.text, this.inline) } },
    template: '<component :is="inline ? \'span\' : tag" class="rich" v-html="html"></component>',
  }

  /* ---------- 弹窗（使用原生 <dialog>，自带焦点锁定和 Esc 关闭） ---------- */
  S.components.AppModal = {
    props: { title: String, wide: Boolean, busy: Boolean, icon: String, tone: String },
    emits: ['close'],
    setup(props, { emit }) {
      const el = ref()
      onMounted(() => { try { el.value.showModal() } catch { el.value.setAttribute('open', '') } })
      onBeforeUnmount(() => { try { el.value?.close() } catch { /* noop */ } })
      const cancel = () => { if (!props.busy) emit('close') }
      const backdrop = (event) => { if (event.target === el.value) cancel() }
      return { el, cancel, backdrop }
    },
    template: `<dialog ref="el" class="modal" :class="{ 'modal--wide': wide }" @cancel.prevent="cancel" @mousedown="backdrop" :aria-labelledby="'modal-title-' + $.uid">
      <div class="modal__sheet">
        <header class="modal__head">
          <span v-if="icon" class="modal__icon" :class="tone ? 'modal__icon--' + tone : ''"><icon :name="icon" :size="22"/></span>
          <h2 :id="'modal-title-' + $.uid">{{ title }}</h2>
          <button type="button" class="icon-btn" :disabled="busy" :aria-label="t('common.close')" @click="cancel"><icon name="x"/></button>
        </header>
        <div class="modal__body"><slot/></div>
        <footer v-if="$slots.actions" class="modal__actions"><slot name="actions"/></footer>
      </div></dialog>`,
  }

  /* ---------- 密码输入框 ---------- */
  S.components.PasswordInput = {
    props: { modelValue: String, label: String, id: String, autocomplete: String, toggle: Boolean, error: String, hint: String, disabled: Boolean },
    emits: ['update:modelValue'],
    setup() { return { visible: ref(false) } },
    template: `<div class="field">
      <label :for="id">{{ label }}</label>
      <div class="input-group" :class="{ 'input-group--toggle': toggle }">
        <input :id="id" :type="visible ? 'text' : 'password'" :value="modelValue" :autocomplete="autocomplete" :disabled="disabled"
          :aria-invalid="error ? 'true' : null" :aria-describedby="(error || hint) ? id + '-desc' : null"
          spellcheck="false" @input="$emit('update:modelValue', $event.target.value)">
        <button v-if="toggle" type="button" class="input-group__btn" :aria-pressed="visible" :aria-label="(visible ? t('common.hide') : t('common.show')) + ' ' + label" @click="visible = !visible">
          <icon :name="visible ? 'eyeOff' : 'eye'" :size="18"/><span>{{ visible ? t('common.hide') : t('common.show') }}</span>
        </button>
      </div>
      <p v-if="error" :id="id + '-desc'" class="field__error" role="alert"><icon name="alert" :size="16"/>{{ error }}</p>
      <p v-else-if="hint" :id="id + '-desc'" class="field__hint">{{ hint }}</p>
    </div>`,
  }

  /* ---------- 存储容量条 ---------- */
  S.components.QuotaMeter = {
    props: { compact: Boolean },
    setup() {
      const q = computed(() => S.quota.value)
      const pct = (n) => Math.min(100, n / q.value.max * 100) + '%'
      const level = computed(() => q.value.ratio >= 1 ? 'full' : q.value.ratio >= 0.8 ? 'warn' : 'ok')
      return { q, pct, level }
    },
    template: `<section class="quota" :class="['quota--' + level, { 'quota--compact': compact }]" :aria-label="t('quota.title')">
      <div class="quota__top">
        <span class="quota__title"><icon name="storage" :size="18"/>{{ t('quota.title') }}</span>
        <span class="quota__num">{{ t('quota.of', { a: fmtBytes(q.used + q.reserved), b: fmtBytes(q.max) }) }}</span>
      </div>
      <div class="quota__bar" role="meter" :aria-valuenow="Math.round(q.ratio * 100)" aria-valuemin="0" aria-valuemax="100" :aria-label="t('quota.used')">
        <span class="quota__used" :style="{ width: pct(q.used) }"></span><span class="quota__reserved" :style="{ width: pct(q.reserved) }"></span>
      </div>
      <dl v-if="!compact" class="quota__legend">
        <div><dt><i class="sw sw--used"></i>{{ t('quota.used') }}</dt><dd>{{ fmtBytes(q.used) }}</dd></div>
        <div><dt><i class="sw sw--reserved"></i>{{ t('quota.reserved') }}</dt><dd>{{ fmtBytes(q.reserved) }}</dd></div>
        <div><dt><i class="sw"></i>{{ t('quota.free') }}</dt><dd>{{ fmtBytes(q.free) }}</dd></div>
      </dl>
      <p v-if="level === 'warn'" class="quota__msg"><icon name="alert" :size="16"/>{{ t('quota.warn') }}</p>
    </section>`,
  }

  /* ---------- 轻提示（Toast） ---------- */
  S.components.ToastHost = {
    setup() { return { ui: S.ui } },
    template: `<div class="toasts" role="status" aria-live="polite">
      <transition-group name="toast">
        <p v-for="item in ui.toasts" :key="item.id" class="toast" :class="'toast--' + item.tone">
          <icon :name="item.tone === 'error' ? 'alert' : item.tone === 'ok' ? 'check' : 'info'" :size="18"/>{{ item.text }}
        </p>
      </transition-group></div>`,
  }

  /* ---------- 小组件 ---------- */
  S.components.Spinner = { props: { size: { type: Number, default: 18 } }, template: '<span class="spinner" :style="{ width: size + \'px\', height: size + \'px\' }" aria-hidden="true"></span>' }
  S.components.BrandMark = {
    props: { size: { type: Number, default: 36 } },
    template: `<svg class="brand-mark" :width="size" :height="size" viewBox="0 0 64 64" aria-hidden="true">
      <rect x="3" y="3" width="58" height="58" rx="6" class="brand-mark__bg"/>
      <path d="M14 22h36M14 32h36M14 42h36" class="brand-mark__rule"/>
      <path d="M18 34c3-12 25-16 28-3 2.4 10-9.5 17.5-19.5 13.5" class="brand-mark__pen" pathLength="1"/></svg>`,
  }
})()
